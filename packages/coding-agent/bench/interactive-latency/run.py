#!/usr/bin/env python3
"""Paired interactive latency benchmark for two NeoPi checkouts.

    python3 run.py --control ROOT --candidate ROOT --out DIR --workers N --pairs N \
        [--cpus CPU_LIST] [--case ID ...] [--reps N] [--timeout SECONDS]

Every case in cases.json runs --pairs matched pairs per repetition. A pair runs the control and
candidate checkouts back to back on one pinned CPU against a loopback fixture model; the side that
starts alternates between pairs, so use an even --pairs. Up to --workers pairs run at once, each on
its own CPU from --cpus (default: the CPUs this process may use, minus a reserve for the system, at
most 16).

DIR must be new or empty. The run writes:
    observations.jsonl  one row per completed pair: per-side timings, grades and CPU telemetry,
                        the retained attempt number and whether the pair is valid for comparison
    errors.jsonl        one row per failed attempt: fixed error codes plus case, repetition, pair,
                        CPU, side and allowlisted probe step
    results.jsonl       one row per case and repetition once all of its pairs complete
    summary.json        settings, counts, grades and distributions
No transcripts, terminal output, paths, environment or exception text are recorded. Stdout prints a
selected summary; stderr carries fixed diagnostics only. Keep console output local all the same.

A pair is valid when both sides passed correct and once. Headline timings use valid pairs only;
the same distributions over every completed pair are kept for diagnosis.

Exit status: 0 every planned pair completed and is valid; 1 the run finished but a case repetition
is incomplete, a completed pair is invalid, or no pair is valid; 2 invalid arguments, cases or
host setup; 3 the run stopped because results could not be recorded or an internal error occurred;
130 interrupted.
"""

import argparse
import json
import os
import random
import re
import statistics
import sys
import threading
import time
from pathlib import Path

import workers

HERE = Path(__file__).resolve().parent
CASES = HERE / "cases.json"
CLI_ENTRY = Path("packages/coding-agent/src/cli.ts")
MAX_CPUS = 16
ORDER_SEED = 74123
SCENARIOS = ("default", "narrow", "long draft", "reopen", "resize")
# Case tag -> menu it opens. Case IDs must be "<tag>-<n>", so a custom case cannot carry free text
# into the results.
TAG_MENUS = {"settings": "settings", "picker": "model", "tree": "tree", "extensions": "extensions"}
METRICS = (
    ("startup", "startup_ms", "launch until the typed draft is echoed"),
    (
        "menu_max_step",
        "menu_max_step_ms",
        "slowest menu step from keystroke to matching screen (including focus confirmation for open, cancel and close): "
        "typing the slash command, open, each move, search, filter and search cancel (settings "
        "and model only), and close, over every pass when reopened; the resize step is excluded",
    ),
    ("first_reply", "first_reply_ms", "first-turn submit until the first streamed token shows"),
)
GRADES = ("correct", "once")


def fail(message, status=2):
    """Print a fixed diagnostic and exit; callers never pass paths or user-supplied text."""
    print(f"run.py: error: {message}", file=sys.stderr)
    sys.exit(status)


class Parser(argparse.ArgumentParser):
    """argparse messages echo offending values, often paths; print usage and a fixed message.

    This covers unknown flags, missing arguments and values rejected by the type functions below.
    """

    def error(self, message):
        self.print_usage(sys.stderr)
        fail("invalid or missing arguments; see --help")


def positive(text):
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("expected a positive integer") from None
    if value < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return value


def parse_cpus(text):
    cpus = set()
    for part in text.split(","):
        match = re.fullmatch(r"\s*(\d+)(?:-(\d+))?\s*", part)
        if not match:
            raise argparse.ArgumentTypeError("expected a list such as 0-7,12")
        lo = int(match.group(1))
        hi = int(match.group(2) or lo)
        if hi < lo:
            raise argparse.ArgumentTypeError("descending range")
        cpus.update(range(lo, hi + 1))
    return sorted(cpus)


def default_cpus(available):
    """Leave roughly a fifth of the usable CPUs (at least one) to the system and this runner."""
    reserve = max(1, len(available) // 5) if len(available) > 1 else 0
    return available[: min(MAX_CPUS, len(available) - reserve)]


def checkout(text, flag):
    try:
        root = Path(text).expanduser().resolve()
        ok = (root / CLI_ENTRY).is_file()
    except (OSError, RuntimeError):
        ok = False
    if not ok:
        fail(f"{flag} must be a readable NeoPi checkout root containing {CLI_ENTRY}")
    return str(root)


def valid_case(c, seen):
    if not isinstance(c, dict) or c.get("tag") not in TAG_MENUS:
        return False
    case_id = c.get("id") if isinstance(c.get("id"), str) else ""
    match = re.fullmatch(r"([a-z]+)-([1-9][0-9]?)", case_id)
    return (
        match is not None
        and match.group(1) == c["tag"]
        and c["id"] not in seen
        and c.get("menu") == TAG_MENUS[c["tag"]]
        and c.get("scenario") in SCENARIOS
        and all(
            isinstance(c.get(k), int) and not isinstance(c.get(k), bool)
            for k in ("width", "height", "turns")
        )
        and 20 <= c["width"] <= 500
        and 10 <= c["height"] <= 200
        and 1 <= c["turns"] <= 16
    )


def load_cases(selected):
    try:
        cases = json.loads(CASES.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        fail("cases.json next to run.py could not be read as JSON")
    if not isinstance(cases, list) or not cases:
        fail("cases.json must be a nonempty list")
    seen = set()
    for index, c in enumerate(cases):
        if not valid_case(c, seen):
            fail(
                f"cases.json entry {index} is invalid: IDs are <tag>-<n>, tags are "
                + ", ".join(TAG_MENUS)
                + ", and each tag has a fixed menu"
            )
        seen.add(c["id"])
    if not selected:
        return cases
    if not set(selected) <= seen:
        fail("--case names an ID that is not in cases.json")
    return [c for c in cases if c["id"] in set(selected)]


def prepare_out(text):
    try:
        out = Path(text).expanduser()
        if out.exists():
            if not out.is_dir():
                fail("--out exists and is not a directory")
            if any(out.iterdir()):
                fail("--out is not empty; choose a new directory so earlier runs are kept")
        out.mkdir(parents=True, exist_ok=True)
    except (OSError, RuntimeError):
        fail("--out could not be inspected or created")
    return out


def percentile(values, q):
    """Nearest-rank percentile."""
    ordered = sorted(values)
    rank = max(1, -(-len(ordered) * q // 100))
    return ordered[int(rank) - 1]


def distribution(values):
    values = [v for v in values if v is not None]
    if not values:
        return {"n": 0}
    return {
        "n": len(values),
        "median": round(statistics.median(values), 4),
        "p95": round(percentile(values, 95), 4),
        "p99": round(percentile(values, 99), 4),
        "max": round(max(values), 4),
    }


def ratio(candidate, control):
    return candidate / control if control > 0 else None


def side_values(pairs, side, key):
    return [p["samples"][side][key] for p in pairs]


def pair_ratios(pairs, key):
    return [
        ratio(p["samples"]["candidate"][key], p["samples"]["control"][key]) for p in pairs
    ]


def medians(pairs):
    """Per metric: median per-pair candidate/control ratio and each side's median in ms."""
    def med(values, digits):
        values = [v for v in values if v is not None]
        return round(statistics.median(values), digits) if values else None

    return {
        name: {
            "ratio": med(pair_ratios(pairs, key), 4),
            "candidate_ms": med(side_values(pairs, "candidate", key), 3),
            "control_ms": med(side_values(pairs, "control", key), 3),
        }
        for name, key, _ in METRICS
    }


def aggregate(case, rep, pairs):
    """Fold one case repetition's pairs.

    Side grades cover each side's own trajectories in the retained pairs. Retries are a separate,
    pair-level count: a retry discards both sides of the failed attempt, so it says nothing about
    the side that did not fail. Valid timings use only pairs whose two sides passed every grade.
    """
    retries = sum(p["attempt"] for p in pairs)
    valid = [p for p in pairs if p["valid"]]
    return dict(
        case=case["id"],
        rep=rep,
        tag=case["tag"],
        menu=case["menu"],
        scenario=case["scenario"],
        size=f"{case['width']}x{case['height']}",
        turns=case["turns"],
        pairs=len(pairs),
        valid_pairs=len(valid),
        retries=retries,
        retry_free=int(not retries),
        grade={
            side: {k: int(all(p["samples"][side]["grade"][k] for p in pairs)) for k in GRADES}
            for side in workers.SIDES
        },
        timings={"valid": medians(valid), "all": medians(pairs)},
        fixture_responses={
            side: sum(p["samples"][side]["fixture_responses"] for p in pairs)
            for side in workers.SIDES
        },
    )


class Recorder:
    """Thread-safe JSONL writer that folds completed pairs into per-case results."""

    def __init__(self, out, cases, pairs):
        self.out = out
        self.cases = {c["id"]: c for c in cases}
        self.pairs = pairs
        self.lock = threading.Lock()
        self.groups = {}
        self.results = []
        self.completed = []
        self.errors = []
        self.files = {
            name: (out / f"{name}.jsonl").open("w", encoding="utf-8")
            for name in ("observations", "errors", "results")
        }

    def _write(self, name, row):
        f = self.files[name]
        f.write(json.dumps(row, separators=(",", ":")) + "\n")
        f.flush()

    def emit(self, kind, row):
        with self.lock:
            if kind == "error":
                self.errors.append(row)
                self._write("errors", row)
                return
            self.completed.append(row)
            self._write("observations", row)
            slot = (row["id"], row["rep"])
            group = self.groups.setdefault(slot, {})
            group[row["idx"]] = row
            if len(group) == self.pairs:
                result = aggregate(
                    self.cases[row["id"]], row["rep"], [group[i] for i in sorted(group)]
                )
                self.results.append(result)
                self._write("results", result)

    def close(self):
        for f in self.files.values():
            f.close()


def summarize(opt, cases, cpus, pool, recorder, runner_pinned, stopped, wall):
    planned = len(cases) * opt.reps
    done = {(r["case"], r["rep"]) for r in recorder.results}
    incomplete = [
        dict(case=c["id"], rep=rep, pairs_completed=len(recorder.groups.get((c["id"], rep), {})))
        for rep in range(opt.reps)
        for c in cases
        if (c["id"], rep) not in done
    ]
    codes = {}
    for e in recorder.errors:
        key = e["error"] + (f":{e['probe_error']}" if "probe_error" in e else "")
        codes[key] = codes.get(key, 0) + 1
    pairs = recorder.completed
    valid = [p for p in pairs if p["valid"]]

    def series(subset, key):
        return {
            "ratio": distribution(pair_ratios(subset, key)),
            "candidate_ms": distribution(side_values(subset, "candidate", key)),
            "control_ms": distribution(side_values(subset, "control", key)),
        }

    def rate(values):
        values = list(values)
        return round(sum(values) / len(values), 4) if values else None

    results = recorder.results
    return {
        "about": (
            "Each pair runs both checkouts back to back on one pinned CPU, alternating which side "
            "starts, against a loopback fixture model, so no tokens are billed. ratio is "
            "candidate/control per pair: below 1 means the candidate was faster. A pair is valid "
            "when both sides passed correct and once; metrics.*.valid uses valid pairs only and is "
            "the comparison, metrics.*.all adds grade-failing pairs for diagnosis only. Spikes are "
            "included; p95/p99 are nearest-rank. Side grades are rates over complete case "
            "repetitions: correct requires that side's exact expected trajectory in every retained "
            "pair; once requires exactly one first-turn request and as many foreground requests in "
            "total as turns (per-turn uniqueness is covered by correct). retry_free is separate and "
            "pair-level: the share of complete case repetitions in which no pair needed a second "
            "attempt after a probe failure; a retry discards both sides of the failed attempt."
        ),
        "settings": {
            "workers": opt.workers,
            "cpus": cpus,
            "pairs_per_case": opt.pairs,
            "reps": opt.reps,
            "probe_timeout_s": opt.timeout,
            "order_seed": ORDER_SEED,
            "runner_on_spare_cpus": runner_pinned,
            "cases": [c["id"] for c in cases],
        },
        "usage": {
            "cpus_used": sorted(pool.cpus_used),
            "peak_concurrent_pairs": pool.peak_concurrency,
            "wall_s": round(wall, 1),
            "fixture_responses": sum(
                p["samples"][s]["fixture_responses"] for p in pairs for s in workers.SIDES
            ),
            "billable_tokens": 0,
        },
        "counts": {
            "pairs_planned": planned * opt.pairs,
            "pairs_completed": len(pairs),
            "pairs_valid": len(valid),
            "pairs_invalid": len(pairs) - len(valid),
            "pairs_retried": sum(1 for p in pairs if p["attempt"]),
            "failed_attempts": len(recorder.errors),
            "errors": dict(sorted(codes.items())),
            "case_reps_planned": planned,
            "case_reps_complete": len(results),
            "incomplete": incomplete,
            "interrupted": stopped == "interrupted",
            "aborted": stopped if stopped in ("recorder", "internal") else None,
        },
        "grade": {
            **{
                side: {k: rate(r["grade"][side][k] for r in results) for k in GRADES}
                for side in workers.SIDES
            },
            "retry_free": rate(r["retry_free"] for r in results),
        },
        "metrics": {
            name: {"measures": meaning, "valid": series(valid, key), "all": series(pairs, key)}
            for name, key, meaning in METRICS
        },
        "per_case": [
            dict(
                case=r["case"],
                rep=r["rep"],
                pairs=r["pairs"],
                valid_pairs=r["valid_pairs"],
                retry_free=r["retry_free"],
                **{side: r["grade"][side] for side in workers.SIDES},
                **{f"{name}_ratio": r["timings"]["valid"][name]["ratio"] for name, _, _ in METRICS},
            )
            for r in sorted(results, key=lambda r: (r["case"], r["rep"]))
        ],
    }


def report(summary):
    c = summary["counts"]
    g = summary["grade"]
    print(
        f"pairs {c['pairs_completed']}/{c['pairs_planned']} (valid {c['pairs_valid']}, "
        f"invalid {c['pairs_invalid']}, retried {c['pairs_retried']}), case reps "
        f"{c['case_reps_complete']}/{c['case_reps_planned']}, failed attempts {c['failed_attempts']}"
        + (" (interrupted)" if c["interrupted"] else "")
        + (f" (stopped: {c['aborted']})" if c["aborted"] else "")
    )
    for side in workers.SIDES:
        print(f"grade {side:<9} correct {g[side]['correct']}  once {g[side]['once']}")
    print(f"retry-free case reps {g['retry_free']}")
    print(
        f"{'metric':<14} {'pairs':<6} {'series':<13} {'n':>4} "
        f"{'median':>10} {'p95':>10} {'p99':>10} {'max':>10}"
    )
    for name, m in summary["metrics"].items():
        for scope in ("valid", "all"):
            for series in ("ratio", "candidate_ms", "control_ms"):
                d = m[scope][series]
                cells = [d.get(k, "-") for k in ("median", "p95", "p99", "max")]
                print(
                    f"{name:<14} {scope:<6} {series:<13} {d['n']:>4} "
                    + " ".join(f"{v:>10}" for v in cells)
                )
    print("valid: both sides passed correct and once (compare these); all: diagnosis only")
    for name, m in summary["metrics"].items():
        print(f"{name}: {m['measures']}")
    if c["errors"]:
        print("errors " + ", ".join(f"{k} {v}" for k, v in c["errors"].items()))


def main():
    # prog is fixed so usage lines never echo the invocation path.
    p = Parser(
        prog="run.py",
        description="Paired interactive latency benchmark: control vs candidate NeoPi checkouts.",
        allow_abbrev=False,
    )
    p.add_argument("--control", required=True, help="baseline checkout root")
    p.add_argument("--candidate", required=True, help="checkout root under test")
    p.add_argument("--out", required=True, help="new or empty output directory")
    p.add_argument("--workers", required=True, type=positive, help="concurrent pairs")
    p.add_argument(
        "--pairs", required=True, type=positive, help="pairs per case and repetition (use even)"
    )
    p.add_argument("--cpus", type=parse_cpus, help="CPUs to pin pairs to, e.g. 0-7 (max 16)")
    p.add_argument("--case", action="append", default=[], help="case id (repeatable)")
    p.add_argument("--reps", type=positive, default=1, help="repetitions (default 1)")
    p.add_argument(
        "--timeout", type=positive, default=65, help="seconds per probe run (default 65)"
    )
    opt = p.parse_args()

    if not workers.PROBE.is_file():
        fail("probe.py is missing next to run.py")
    roots = {
        "control": checkout(opt.control, "--control"),
        "candidate": checkout(opt.candidate, "--candidate"),
    }
    cases = load_cases(opt.case)
    available = sorted(os.sched_getaffinity(0))
    if opt.cpus is None:
        cpus = default_cpus(available)
    else:
        cpus = opt.cpus
        if not set(cpus) <= set(available):
            fail("--cpus includes CPUs this process may not use")
        if len(cpus) > MAX_CPUS:
            fail(f"--cpus lists {len(cpus)} CPUs; the maximum is {MAX_CPUS}")
    if not cpus:
        fail("no CPUs available for pinned pairs")
    if opt.workers > len(cpus):
        fail(f"--workers {opt.workers} exceeds the {len(cpus)} pinned CPUs")
    out = prepare_out(opt.out)
    if opt.pairs % 2:
        print(
            "run.py: note: an odd --pairs runs one side first more often within each case",
            file=sys.stderr,
        )

    # Keep this scheduler off the measured CPUs when spare ones exist; threads inherit it.
    spare = set(available) - set(cpus)
    if spare:
        os.sched_setaffinity(0, spare)

    jobs = [
        dict(case=c, rep=rep, idx=idx, reverse=(idx + rep + j) % 2 == 1)
        for rep in range(opt.reps)
        for idx in range(opt.pairs)
        for j, c in enumerate(cases)
    ]
    random.Random(ORDER_SEED).shuffle(jobs)

    recorder = Recorder(out, cases, opt.pairs)
    pool = workers.PairPool(cpus, opt.workers, opt.timeout, roots, recorder.emit)
    stopped = None
    start = time.monotonic()
    try:
        pool.run(jobs)
    except KeyboardInterrupt:
        stopped = "interrupted"
    except workers.PoolFailure as failure:
        stopped = failure.code
    finally:
        recorder.close()
    summary = summarize(
        opt, cases, cpus, pool, recorder, bool(spare), stopped, time.monotonic() - start
    )
    (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    report(summary)
    if stopped == "interrupted":
        sys.exit(130)
    if stopped == "recorder":
        fail("results could not be written to --out; the run stopped early", 3)
    if stopped:
        fail("internal error in a worker; the run stopped early", 3)
    c = summary["counts"]
    problems = []
    if not c["pairs_valid"]:
        problems.append("no valid pair; there is no comparable timing (see errors.jsonl)")
    if c["pairs_invalid"]:
        problems.append(
            f"{c['pairs_invalid']} completed pairs failed a side grade and are excluded from "
            "valid timings (see observations.jsonl)"
        )
    if c["incomplete"]:
        problems.append("some case repetitions are incomplete; see summary.json")
    for problem in problems:
        print(f"run.py: {problem}", file=sys.stderr)
    if problems:
        sys.exit(1)


if __name__ == "__main__":
    # Exception text and tracebacks can contain local paths; report fixed diagnostics only.
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except OSError:
        fail("a benchmark file, directory or host interface could not be used", 3)
    except Exception:
        fail("internal error; details are not printed", 3)

"""Pinned pair scheduler and grader for the interactive latency benchmark.

A job is one matched pair: the control and candidate checkouts run back to back on the same
pinned CPU, and the side that runs first alternates between jobs. Each worker borrows a free CPU
for one pair and returns it afterwards, so slots are reused as soon as they are idle.

Only allowlisted numbers and event names leave this module. Probe stdout is parsed but never
stored, probe stderr is discarded, and failures are reported as fixed codes without exception text.
A failure to record results, or any other unexpected worker error, stops the pool and surfaces as
PoolFailure with a fixed code; worker threads never print tracebacks.
"""

import json
import math
import os
import queue
import random
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROBE = HERE / "probe.py"
SIDES = ("control", "candidate")
TASK_FIELDS = ("width", "height", "scenario", "menu", "turns")
IGNORED_EVENTS = ("fixture.listen", "debug.ready", "pty.firstByte")
TELEMETRY_NUMBERS = (
    "atMs",
    "runNs",
    "waitNs",
    "slices",
    "processTicks",
    "debugRoundTripMs",
)
TELEMETRY_IO = ("read_bytes", "write_bytes")
# [total, idle, iowait, steal] jiffies for the pinned CPU and, summed, its SMT siblings.
TELEMETRY_CPU = ("self", "siblings")
PROBE_ERRORS = frozenset(
    (
        "bad-task",
        "bad-root",
        "missing-tool",
        "pin",
        "namespace",
        "timeout",
        "exited",
        "exit-status",
        "debug-protocol",
        "terminated",
        "internal",
    )
)
FIXTURE_MODEL = "echo"
ATTEMPTS = 2
KILL_GRACE_S = 5


class ProbeFailure(Exception):
    """A failed probe run, identified only by fixed codes and an allowlisted event name."""

    def __init__(self, code, probe_error=None, step=None):
        super().__init__(code)
        self.code = code
        self.probe_error = probe_error
        self.step = step


class PoolFailure(Exception):
    """The pool stopped early: "recorder" (emit raised) or "internal" (any other worker error)."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def expected_events(case):
    """The exact ordered probe and request events one correct trajectory produces."""
    m = case["menu"]
    n = case["turns"]
    times = 1 + (case["scenario"] == "reopen")
    expected = ["paint", "ready", "echo", "interactive", "clear"]
    for _ in range(times):
        expected.extend([m + ".typed", m + ".open"])
        if case["scenario"] == "resize":
            expected.append("resized")
        if m in ("settings", "model"):
            expected.extend(
                [m + ".down" + str(i) for i in range(1 if m == "model" else 3)]
                + [m + ".search", m + ".filter", m + ".cancel"]
            )
        expected.append(m + ".close")
    for i in range(n):
        expected.extend(
            [
                f"hillturn{i}.typed",
                f"hillturn{i}.submit",
                f"request.{i}",
                f"hillturn{i}.first",
                f"hillturn{i}.last",
            ]
        )
    expected.append("exit")
    return expected


def allowed_events(case):
    """The finite set of event names that may be persisted for this case."""
    return frozenset(
        expected_events(case)
        + list(IGNORED_EVENTS)
        + [f"sent.{i}" for i in range(case["turns"])]
    )


def grade(case, names):
    """Grade one trajectory from its ordered event names.

    correct: the exact expected sequence was observed (echo, menu navigation, every turn, exit)
    and every turn's fixture response was sent once, in order.
    once: exactly one first-turn request and as many foreground requests in total as turns.
    Per-turn uniqueness is covered by correct, which requires the exact request sequence.
    Retries are a property of the pair, not of either side's trajectory; see PairPool._pair.
    """
    n = case["turns"]
    expected = expected_events(case)
    relevant = [
        k for k in names if k not in IGNORED_EVENTS and not k.startswith("sent.")
    ]
    ok = relevant == expected and [k for k in names if k.startswith("sent.")] == [
        f"sent.{i}" for i in range(n)
    ]
    return {
        "correct": int(ok),
        "once": int(
            names.count("request.0") == 1
            and sum(k.startswith("request.") for k in names) == n
        ),
    }


def pair_valid(samples):
    """1 when both sides of a pair passed correct and once, so its timings may be compared."""
    return int(all(samples[s]["grade"]["correct"] and samples[s]["grade"]["once"] for s in SIDES))


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _clean_telemetry(records):
    clean = []
    for rec in records:
        if not isinstance(rec, dict):
            continue
        row = {}
        for key in TELEMETRY_NUMBERS:
            value = _number(rec.get(key))
            if value is not None:
                row[key] = value
        io = rec.get("io")
        if isinstance(io, dict):
            counters = {
                k: io[k] for k in TELEMETRY_IO if _number(io.get(k)) is not None
            }
            if counters:
                row["io"] = counters
        for key in TELEMETRY_CPU:
            value = rec.get(key)
            if (
                isinstance(value, list)
                and len(value) == 4
                and all(_number(v) is not None for v in value)
            ):
                row[key] = value
        clean.append(row)
    return clean


def measure(case, raw, cpu):
    """Turn one probe report into an allowlisted sample, or raise ProbeFailure."""
    if not isinstance(raw, dict):
        raise ProbeFailure("invalid_output")
    events = raw.get("events")
    observed = raw.get("observations")
    telemetry = raw.get("telemetry")
    if (
        not isinstance(events, dict)
        or not isinstance(observed, list)
        or not isinstance(telemetry, list)
        or not all(
            isinstance(o, dict)
            and isinstance(o.get("event"), str)
            and _number(o.get("monoMs")) is not None
            for o in observed
        )
    ):
        raise ProbeFailure("invalid_output")
    if raw.get("cpu") != cpu:
        raise ProbeFailure("cpu_mismatch")
    names = [o["event"] for o in observed]
    sent = [o for o in observed if o["event"].startswith("sent.")]
    if not sent or any(o.get("model") != FIXTURE_MODEL for o in sent):
        raise ProbeFailure("model_mismatch")
    startup = _number(events.get("interactive"))
    reply = _number(events.get("hillturn0.first"))
    # Each menu step's elapsedMs runs from its keystroke to the first matching screen: typing the
    # slash command, open, each move, search, filter, search cancel and close (every pass when
    # reopened). The resize step is not a menu event and is excluded.
    menu_times = [
        o["elapsedMs"]
        for o in observed
        if o["event"].startswith(case["menu"] + ".")
        and _number(o.get("elapsedMs")) is not None
    ]
    if startup is None or reply is None or not menu_times:
        raise ProbeFailure("missing_event")
    allowed = allowed_events(case)
    return {
        "cpu": cpu,
        "model": FIXTURE_MODEL,
        "fixture_responses": len(sent),
        "grade": grade(case, names),
        "startup_ms": startup,
        "menu_max_step_ms": max(menu_times),
        "first_reply_ms": reply,
        "events": {
            k: v
            for k, v in events.items()
            if isinstance(k, str) and k in allowed and _number(v) is not None
        },
        "timeline": [[o["event"], o["monoMs"]] for o in observed if o["event"] in allowed],
        "telemetry": _clean_telemetry(telemetry),
    }


class PairPool:
    """Runs matched pairs on pinned CPUs with a fixed number of concurrent workers."""

    def __init__(self, cpus, workers, timeout, roots, emit):
        self.cpus = list(cpus)
        self.workers = workers
        self.timeout = timeout
        self.roots = roots
        self.emit = emit
        self.stop = threading.Event()
        self._lock = threading.Lock()
        self._active = set()
        self._busy = 0
        self.peak_concurrency = 0
        self.cpus_used = set()
        self.failure = None

    def run(self, jobs):
        pending = queue.Queue()
        for job in jobs:
            pending.put(job)
        free = queue.Queue()
        for cpu in self.cpus:
            free.put(cpu)
        scratch = tempfile.mkdtemp(prefix="npi-interactive-latency-")
        try:
            threads = [
                threading.Thread(
                    target=self._worker, args=(pending, free, scratch), daemon=True
                )
                for _ in range(self.workers)
            ]
            for t in threads:
                t.start()
            try:
                for t in threads:
                    while t.is_alive():
                        t.join(0.5)
            except KeyboardInterrupt:
                self.stop.set()
                self._interrupt_all()
                for t in threads:
                    t.join()
                raise
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
        if self.failure:
            raise PoolFailure(self.failure)

    def _worker(self, pending, free, scratch):
        while not self.stop.is_set():
            try:
                job = pending.get_nowait()
            except queue.Empty:
                return
            cpu = free.get()
            with self._lock:
                self._busy += 1
                self.peak_concurrency = max(self.peak_concurrency, self._busy)
                self.cpus_used.add(cpu)
            try:
                self._pair(job, cpu, scratch)
            except PoolFailure as failure:
                self._abort(failure.code)
            except Exception:
                self._abort("internal")
            finally:
                with self._lock:
                    self._busy -= 1
                free.put(cpu)

    def _abort(self, code):
        """Stop every worker after the first unrecoverable error; keep only its fixed code."""
        with self._lock:
            if self.failure is None:
                self.failure = code
        self.stop.set()
        self._interrupt_all()

    def _emit(self, kind, row):
        try:
            self.emit(kind, row)
        except Exception:
            raise PoolFailure("recorder") from None

    def _pair(self, job, cpu, scratch):
        case = job["case"]
        order = list(reversed(SIDES)) if job["reverse"] else list(SIDES)
        base = dict(id=case["id"], rep=job["rep"], idx=job["idx"], cpu=cpu)
        for attempt in range(ATTEMPTS):
            start = time.monotonic()
            samples = {}
            side = order[0]
            try:
                for side in order:
                    raw = self._probe(case, self.roots[side], cpu, scratch)
                    samples[side] = measure(case, raw, cpu)
            except ProbeFailure as failure:
                detail = dict(error=failure.code)
                if failure.probe_error:
                    detail["probe_error"] = failure.probe_error
                if failure.step:
                    detail["step"] = failure.step
            except Exception:
                detail = dict(error="internal")
            else:
                row = dict(
                    base, order=order, attempt=attempt, valid=pair_valid(samples), samples=samples
                )
                self._emit("pair", row)
                return
            self._emit("error", dict(base, attempt=attempt, side=side, **detail))
            if self.stop.is_set() or time.monotonic() - start > 1.4 * self.timeout:
                return
            time.sleep(random.uniform(0.25, 0.8))

    def _probe(self, case, root, cpu, scratch):
        if self.stop.is_set():
            raise ProbeFailure("interrupted")
        task = json.dumps({k: case[k] for k in TASK_FIELDS}, separators=(",", ":"))
        workdir = tempfile.mkdtemp(dir=scratch)
        env = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "HOME": workdir,
            "TMPDIR": workdir,
            "LANG": "C.UTF-8",
        }
        try:
            proc = subprocess.Popen(
                ["taskset", "-c", str(cpu), sys.executable, str(PROBE), task, root],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd=workdir,
                env=env,
                start_new_session=True,
            )
        except OSError:
            shutil.rmtree(workdir, ignore_errors=True)
            raise ProbeFailure("launch") from None
        with self._lock:
            self._active.add(proc)
        try:
            try:
                out, _ = proc.communicate(timeout=self.timeout)
            except subprocess.TimeoutExpired:
                self._stop_probe(proc)
                raise ProbeFailure("timeout") from None
            if self.stop.is_set():
                raise ProbeFailure("interrupted")
            lines = out.decode("utf-8", errors="replace").strip().splitlines()
            try:
                report = json.loads(lines[-1])
            except (IndexError, ValueError):
                report = None
            if proc.returncode:
                raise _probe_exit(report, case)
            if report is None:
                raise ProbeFailure("invalid_output")
            return report
        finally:
            with self._lock:
                self._active.discard(proc)
            shutil.rmtree(workdir, ignore_errors=True)

    def _stop_probe(self, proc):
        # SIGTERM lets the probe clean up its namespaced CLI before the SIGKILL fallback.
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(proc.pid, sig)
            except ProcessLookupError:
                break
            try:
                proc.communicate(timeout=KILL_GRACE_S)
                break
            except subprocess.TimeoutExpired:
                continue

    def _interrupt_all(self):
        # Best effort and never raises: it runs inside worker exception handlers during _abort.
        with self._lock:
            procs = list(self._active)
        for proc in procs:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass


def _probe_exit(report, case):
    """Map a failed probe's stdout report onto allowlisted codes only."""
    probe_error = step = None
    if isinstance(report, dict):
        if isinstance(report.get("error"), str) and report["error"] in PROBE_ERRORS:
            probe_error = report["error"]
        if isinstance(report.get("step"), str) and report["step"] in allowed_events(case):
            step = report["step"]
    return ProbeFailure("probe_exit", probe_error, step)

#!/usr/bin/env python3
"""One pinned, isolated PTY run of the NeoPi interactive CLI.

Usage: python3 probe.py JSON_TASK ROOT

JSON_TASK holds width, height, scenario, menu and turns. ROOT is a checkout
containing packages/coding-agent/src/cli.ts. The caller pins this process to
exactly one CPU (for example with taskset). The CLI runs inside fresh user,
PID, mount and network namespaces with only loopback up, against the local
synthetic SSE fixture in stream.mjs, with a throwaway HOME and no session.

Success: exit 0 and one stdout JSON line {events, observations, telemetry, cpu}.
Failure: exit 1 (2 for invalid arguments) and one stdout JSON line
{error, step} with a fixed error code. Nothing is written to stderr, and no
screen text, input, request payload, path, environment or exception text is
ever emitted.
"""

import ctypes
import errno
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURE = HERE / "stream.mjs"
FIXTURE_PORT = 18975
CLI = Path("packages", "coding-agent", "src", "cli.ts")
SCENARIOS = {"default", "narrow", "long draft", "reopen", "resize"}
MENU = re.compile(r"[a-z][a-z-]{0,23}\Z")
# Each benchmark menu's frame title, as drawn after the top border's rule. A
# menu is open only while its title is on screen and input focus has left the
# composer; status messages that merely mention the menu don't qualify.
MENU_TITLES = {
    "settings": r"Settings",
    "model": r"(?:Session|Task) model|Models",
    "tree": r"Session tree",
    "extensions": r"Extension Control Center",
}
SELECTED = "❯"  # list selection pointer in the default symbol preset
FIXTURE_EVENT = re.compile(r"(?:fixture\.listen|(?:request|sent)\.\d{1,3})\Z")
SOCKET_PATH_LIMIT = 100  # AF_UNIX sun_path is 108 bytes; keep headroom.
NAMESPACE = ["--user", "--map-root-user", "--net", "--pid", "--fork", "--mount-proc"]
# $1=ip  $2=fixture (empty: none)  $3=bun  $4=fixture log  $5=port  $6..=CLI
LAUNCH = (
    '"$1" link set lo up || exit 1; '
    'if [ -n "$2" ]; then "$3" "$2" "$4" "$5" >/dev/null 2>&1 & fi; '
    'shift 5; exec "$@"'
)
clock = time.perf_counter_ns


class Fail(Exception):
    def __init__(self, code, step=None, status=1):
        super().__init__(code)
        self.code = code
        self.step = step
        self.status = status


def emit(payload):
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def parse_task(raw):
    try:
        task = json.loads(raw)
    except ValueError:
        raise Fail("bad-task", status=2)
    if not isinstance(task, dict):
        raise Fail("bad-task", status=2)

    def integer(name, low, high):
        value = task.get(name)
        if type(value) is not int or not low <= value <= high:
            raise Fail("bad-task", status=2)
        return value

    width = integer("width", 40, 1000)
    height = integer("height", 10, 500)
    turns = integer("turns", 0, 99)
    scenario = task.get("scenario")
    menu = task.get("menu")
    if scenario not in SCENARIOS or not isinstance(menu, str) or not MENU.match(menu):
        raise Fail("bad-task", status=2)
    return dict(width=width, height=height, turns=turns, scenario=scenario, menu=menu)


def tool(name):
    path = shutil.which(name)
    if not path:
        raise Fail("missing-tool")
    return path


def pinned_cpu():
    cpus = os.sched_getaffinity(0)
    if len(cpus) != 1:
        raise Fail("pin")
    return next(iter(cpus))


def cpu_list(text):
    cpus = set()
    for part in text.strip().split(","):
        if not part:
            continue
        low, _, high = part.partition("-")
        cpus.update(range(int(low), int(high or low) + 1))
    return cpus


def smt_siblings(cpu):
    path = Path("/sys/devices/system/cpu", f"cpu{cpu}", "topology", "thread_siblings_list")
    try:
        return sorted(cpu_list(path.read_text()) - {cpu})
    except (OSError, ValueError):
        return []


LIBC = ctypes.CDLL(None, use_errno=True)


def die_with_parent():
    """Pre-exec hook: SIGKILL the namespace launcher if this probe dies."""
    LIBC.prctl(1, signal.SIGKILL, 0, 0, 0)  # PR_SET_PDEATHSIG


def make_home():
    home = tempfile.mkdtemp(prefix="nil-")
    if len(os.fsencode(os.path.join(home, "d.sock"))) <= SOCKET_PATH_LIMIT:
        return home
    shutil.rmtree(home, ignore_errors=True)
    return tempfile.mkdtemp(prefix="nil-", dir="/tmp")


def check_namespaces(unshare, ip):
    try:
        done = subprocess.run(
            [unshare, *NAMESPACE, ip, "link", "set", "lo", "up"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except subprocess.TimeoutExpired:
        raise Fail("namespace")
    if done.returncode:
        raise Fail("namespace")


def models_yaml():
    return f"""providers:
  fake:
    baseUrl: http://127.0.0.1:{FIXTURE_PORT}/v1
    api: openai-completions
    apiKey: synthetic-fixture
    models:
      - id: echo
        name: Echo
        api: openai-completions
        reasoning: false
        input: [text]
        cost: {{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }}
        contextWindow: 200000
        maxTokens: 1000
"""


def menu_frame(menu):
    """Pattern for the menu's frame title; other menus fall back to their name."""
    title = MENU_TITLES.get(menu, re.escape(menu))
    return re.compile(rf"─ (?:{title})\b", re.IGNORECASE)


def selection(text):
    """Labels of the selected list rows: text after the pointer, up to the next frame edge."""
    labels = []
    for line in text.splitlines():
        _, pointer, rest = line.partition(SELECTED)
        if pointer:
            labels.append(rest.split("│", 1)[0].strip())
    return tuple(labels)


def run(case, root, cpu, tools, home):
    wd = Path(home, "project")
    wd.mkdir()
    agent = Path(home, "agent")
    agent.mkdir()
    sock = os.path.join(home, "d.sock")
    trace = os.path.join(home, "events.jsonl")
    Path(trace).write_text("")
    (agent / "config.yml").write_text("startup:\n  setupWizard: false\n  quiet: true\n")
    turns = case["turns"]
    menu = case["menu"]
    env = dict(
        HOME=home,
        PATH=os.environ.get("PATH", os.defpath),
        LANG="C.UTF-8",
        TERM="xterm-256color",
        COLORTERM="truecolor",
        PI_CODING_AGENT_DIR=str(agent),
        OMP_TUI_DEBUG=sock,
        OMP_SKIP_VERSION_CHECK="1",
        NO_UPDATE_NOTIFIER="1",
        XDG_CONFIG_HOME=os.path.join(home, ".config"),
        XDG_CACHE_HOME=os.path.join(home, ".cache"),
        XDG_DATA_HOME=os.path.join(home, ".local", "share"),
        TMPDIR=home,
        BUN_INSTALL_CACHE_DIR=os.path.join(home, ".cache", "bun"),
        BUN_CONFIG_NO_INSTALL="1",
    )
    cli = [tools["bun"], str(root / CLI)]
    fixture = ""
    if turns:
        (agent / "models.yml").write_text(models_yaml())
        fixture = str(FIXTURE)
        cli += ["--model", "fake/echo"]
    cli += ["--no-session", "--offline"]
    command = [
        tools["unshare"], *NAMESPACE, "--kill-child",
        tools["sh"], "-c", LAUNCH, "probe",
        tools["ip"], fixture, tools["bun"], trace, str(FIXTURE_PORT), *cli,
    ]
    siblings = smt_siblings(cpu)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", case["height"], case["width"], 0, 0))
    start_unix_ms = time.time_ns() / 1e6
    start = clock()
    proc = subprocess.Popen(
        command,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        cwd=wd,
        env=env,
        start_new_session=True,
        preexec_fn=die_with_parent,
    )
    os.close(slave)
    conn = None
    stream = None
    last = ""
    events = {}
    telemetry = []
    next_sample = 0
    child = None

    def child_pid():
        """Host PID of the namespaced CLI: the launcher's only child."""
        nonlocal child
        if child is None:
            try:
                ids = Path("/proc", str(proc.pid), "task", str(proc.pid), "children").read_text().split()
            except OSError:  # kernels without CONFIG_PROC_CHILDREN
                ids = []
                for entry in os.scandir("/proc"):
                    if entry.name.isdigit():
                        try:
                            stat = Path(entry.path, "stat").read_text().rsplit(")", 1)[1].split()
                        except (OSError, IndexError):
                            continue
                        if stat[1] == str(proc.pid):
                            ids.append(entry.name)
            if ids:
                child = ids[0]
        return child

    def cpu_rows():
        rows = {}
        wanted = {f"cpu{c}" for c in [cpu, *siblings]}
        for line in Path("/proc/stat").read_text().splitlines():
            name, *values = line.split()
            if name in wanted:
                fields = list(map(int, values[:8]))
                rows[int(name[3:])] = [sum(fields), fields[3], fields[4], fields[7]]
        return rows

    def sample(force=False):
        nonlocal next_sample
        now = clock()
        if not force and now < next_sample:
            return
        next_sample = now + 100_000_000
        rec = {"atMs": round((now - start) / 1e6, 2)}
        try:
            rows = cpu_rows()
            if cpu in rows:
                rec["self"] = rows[cpu]
            peers = [rows[c] for c in siblings if c in rows]
            if peers:
                rec["siblings"] = [sum(col) for col in zip(*peers)]
            pid = child_pid()
            if pid:
                proc_dir = Path("/proc", pid)
                rec["runNs"], rec["waitNs"], rec["slices"] = map(int, (proc_dir / "schedstat").read_text().split())
                io = {}
                for line in (proc_dir / "io").read_text().splitlines():
                    key, _, value = line.partition(":")
                    if key in ("read_bytes", "write_bytes"):
                        io[key] = int(value)
                rec["io"] = io
                stat = (proc_dir / "stat").read_text().rsplit(")", 1)[1].split()
                rec["processTicks"] = int(stat[11]) + int(stat[12])
        except (OSError, ValueError, IndexError):
            pass
        telemetry.append(rec)

    def log(event, since=start):
        now = clock()
        elapsed = round((now - since) / 1e6, 3)
        events[event] = elapsed
        line = json.dumps({"probe": 1, "event": event, "monoMs": round((now - start) / 1e6, 3), "elapsedMs": elapsed})
        fd = os.open(trace, os.O_WRONLY | os.O_APPEND)
        try:
            os.write(fd, (line + "\n").encode())
        finally:
            os.close(fd)

    def pump(timeout):
        if not select.select([master], [], [], timeout)[0]:
            return
        try:
            data = os.read(master, 65536)
        except OSError as err:
            if err.errno == errno.EIO:
                return
            raise
        if data and "pty.firstByte" not in events:
            log("pty.firstByte")

    def ask(name, end, request):
        """One debug-socket round trip: the reply object, or None until the socket is up or when not ok."""
        nonlocal conn, stream
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise Fail("timeout", name)
        if conn is None:
            if not os.path.exists(sock):
                return None
            candidate = socket.socket(socket.AF_UNIX)
            candidate.settimeout(remaining)
            try:
                candidate.connect(sock)
            except socket.timeout:
                candidate.close()
                raise Fail("timeout", name)
            except OSError:
                candidate.close()
                return None
            conn = candidate
            stream = conn.makefile("rb")
            log("debug.ready")
        conn.settimeout(max(end - time.monotonic(), 0.001))
        try:
            conn.sendall(request)
            sent = clock()
            line = stream.readline()
        except socket.timeout:
            raise Fail("timeout", name)
        except OSError:
            raise Fail("debug-protocol", name)
        gap = (clock() - sent) / 1e6
        if gap > 30:
            sample(True)
            telemetry[-1]["debugRoundTripMs"] = round(gap, 3)
        try:
            reply = json.loads(line)
        except ValueError:
            raise Fail("debug-protocol", name)
        if not isinstance(reply, dict) or not reply.get("ok"):
            return None
        return reply

    def screen(name, end):
        reply = ask(name, end, b'{"op":"text"}\n')
        if reply is None or not isinstance(reply.get("lines"), list):
            return None
        return "\n".join(str(row).rstrip() for row in reply["lines"]).strip()

    def focus(name, end):
        """(focused component kind, overlay count), or None while nothing is focused."""
        reply = ask(name, end, b'{"op":"info"}\n')
        if reply is None:
            return None
        focused = reply.get("focused")
        overlays = reply.get("overlays")
        if not isinstance(focused, str) or type(overlays) is not int:
            return None
        return focused, overlays

    def wait_for(name, pred, since, timeout=12, state=None):
        """Log `name` once the screen satisfies `pred` and, when given, the focus state satisfies `state`."""
        nonlocal last
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            sample()
            pump(0.002)
            if proc.poll() is not None:
                raise Fail("exited", name)
            text = screen(name, end)
            if text:
                last = text
                if pred(text) and (state is None or state(focus(name, end))):
                    log(name, since)
                    return
        raise Fail("timeout", name)

    def key(name, data, pred, state=None):
        t = clock()
        os.write(master, data)
        wait_for(name, pred, t, 5, state)

    def resize():
        before = last
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", case["height"] + 3, case["width"] + 12, 0, 0))
        pid = child_pid()
        if pid is None:
            raise Fail("exited", "resized")
        try:
            os.kill(int(pid), signal.SIGWINCH)
        except ProcessLookupError:
            raise Fail("exited", "resized")
        wait_for("resized", lambda x: x != before and opened(x), clock(), 4)

    sample(True)
    try:
        wait_for("paint", lambda x: True, start, 30)
        marker = "echo" if turns else "no-model"
        wait_for("ready", lambda x: marker in x.lower(), start, 30)
        draft = "hillprobe" + ("x" * 40 if case["scenario"] == "long draft" else "")
        key("echo", draft.encode(), lambda x: draft in x)
        log("interactive")
        key("clear", b"\x15", lambda x: "hillprobe" not in x)
        # The composer's focus and overlay state, which closing a menu must restore.
        composer = focus("clear", time.monotonic() + 5)
        if composer is None:
            raise Fail("debug-protocol", "clear")
        slash = "/" + menu
        frame = menu_frame(menu)

        def opened(x):
            return frame.search(x) is not None

        def moved(x, before):
            now = selection(x)
            return opened(x) and bool(before) and bool(now) and all(now) and now != before

        def menu_focused(state):
            return state is not None and state[0] != composer[0]

        def composer_restored(state):
            # A transient startup overlay may have expired meanwhile; the menu's must be gone.
            return state is not None and state[0] == composer[0] and state[1] <= composer[1]

        for _ in range(2 if case["scenario"] == "reopen" else 1):
            key(menu + ".typed", slash.encode(), lambda x: slash in x)
            key(menu + ".open", b"\r", lambda x: opened(x) and slash not in x, menu_focused)
            if case["scenario"] == "resize":
                resize()
            if menu in ("settings", "model"):
                for j in range(1 if menu == "model" else 3):
                    before = selection(last)
                    key(f"{menu}.down{j}", b"\x1b[B", lambda x: moved(x, before))
                key(menu + ".search", b"/", lambda x: opened(x) and "Search:" in x)
                key(menu + ".filter", b"mode", lambda x: opened(x) and "Search: mode" in x)
                key(menu + ".cancel", b"\x1b", lambda x: opened(x) and "Search:" not in x, menu_focused)
            key(
                menu + ".close",
                b"\x1b",
                lambda x: not opened(x) and slash not in x and marker in x.lower(),
                composer_restored,
            )
        for num in range(turns):
            prompt = f"hillturn{num}"
            key(prompt + ".typed", prompt.encode(), lambda x: prompt in x)
            t = clock()
            log(prompt + ".submit")
            os.write(master, b"\r")
            wait_for(prompt + ".first", lambda x: f"Start{num}" in x, t)
            wait_for(prompt + ".last", lambda x: f"Finish{num}" in x, t)
        t = clock()
        try:
            conn.settimeout(8)
            conn.sendall(b'{"op":"quit"}\n')
        except OSError:
            raise Fail("debug-protocol", "exit")
        end = time.monotonic() + 8
        while proc.poll() is None and time.monotonic() < end:
            pump(0.01)
        if proc.poll() is None:
            raise Fail("timeout", "exit")
        if proc.returncode != 0:
            raise Fail("exit-status", "exit")
        log("exit", t)
        return dict(
            events=events,
            observations=read_observations(trace, start_unix_ms),
            telemetry=telemetry,
            cpu=cpu,
        )
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(1)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
        if stream:
            stream.close()
        if conn:
            conn.close()
        os.close(master)


def read_observations(trace, start_unix_ms):
    """Merge probe and fixture marks in append order, keeping allowlisted fields."""
    observations = []
    for line in Path(trace).read_text().splitlines():
        try:
            mark = json.loads(line)
        except ValueError:
            raise Fail("internal", "exit")
        if not isinstance(mark, dict) or not isinstance(mark.get("event"), str):
            raise Fail("internal", "exit")
        if mark.get("probe") == 1:
            observations.append({k: mark[k] for k in ("event", "monoMs", "elapsedMs")})
            continue
        event = mark["event"]
        unix_ms = mark.get("unixMs")
        if not FIXTURE_EVENT.match(event) or type(unix_ms) not in (int, float):
            raise Fail("internal", "exit")
        row = {"event": event, "monoMs": round(unix_ms - start_unix_ms, 3)}
        if event != "fixture.listen":
            row["model"] = "echo" if mark.get("model") == "echo" else "other"
        observations.append(row)
    return observations


def main(argv):
    def terminated(*_):
        raise Fail("terminated")

    signal.signal(signal.SIGTERM, terminated)
    home = None
    try:
        if len(argv) != 3:
            raise Fail("bad-task", status=2)
        case = parse_task(argv[1])
        root = Path(argv[2]).resolve()
        if not (root / CLI).is_file():
            raise Fail("bad-root", status=2)
        cpu = pinned_cpu()
        tools = {name: tool(name) for name in ("bun", "ip", "unshare", "sh")}
        if not FIXTURE.is_file():
            raise Fail("missing-tool")
        check_namespaces(tools["unshare"], tools["ip"])
        home = make_home()
        result = run(case, root, cpu, tools, home)
    except Fail as fail:
        emit({"error": fail.code, "step": fail.step})
        return fail.status
    except Exception:
        emit({"error": "internal", "step": None})
        return 1
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if home:
            shutil.rmtree(home, ignore_errors=True)
    emit(result)
    return 0


if __name__ == "__main__":
    sys.stderr = open(os.devnull, "w")
    sys.exit(main(sys.argv))

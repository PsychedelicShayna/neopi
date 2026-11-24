//go:build linux

package lease

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Reference digests produced by Bun.hash.xxHash64 with the two gate seeds
// and seed 0. A mismatch here means Go would bind a different abstract
// name than NeoPi does, and the lease would exclude nobody.
func TestXXH64MatchesReference(t *testing.T) {
	cases := []struct {
		in              string
		high, low, zero string
	}{
		{"", "dd4458733774f8b0", "2ff557a2e70c6e06", "ef46db3751d8e999"},
		{"a", "a053d1cfb2118107", "a3b15dd2e2b5ebdb", "d24ec4f1a98c6e5b"},
		{"abc", "c0151025cd8a94a4", "13c147b69cf27e28", "44bc2cf5ad770999"},
		{"/tmp/x/.journal.jsonl.lease.os", "dc2b7e09678169a9", "73b27c4f1e863e52", "f607fb69b9df1629"},
		{"0123456789abcdef0123456789abcdef0123456789abcdef", "21b572e645bbe6f1", "a47fade2b3c9788a", "e35216444a3c253b"},
		{"ünïcødé/路径/.s.jsonl.lease.os", "85a3c49c7dda8916", "35cd7f3ccd85ebeb", "ba6af3a6f714392d"},
	}
	for _, c := range cases {
		got := [3]string{
			fmt.Sprintf("%016x", xxh64([]byte(c.in), gateSeedHigh)),
			fmt.Sprintf("%016x", xxh64([]byte(c.in), gateSeedLow)),
			fmt.Sprintf("%016x", xxh64([]byte(c.in), 0)),
		}
		want := [3]string{c.high, c.low, c.zero}
		if got != want {
			t.Errorf("xxh64(%q) = %v, want %v", c.in, got, want)
		}
	}
}

func TestSecondAcquireIsRefusedAndNamesTheHolder(t *testing.T) {
	file := filepath.Join(t.TempDir(), "journal.jsonl")
	first, err := Acquire(file)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Release()

	_, err = Acquire(file)
	var inUse *InUseError
	if !errors.As(err, &inUse) {
		t.Fatalf("second Acquire: got %v, want InUseError", err)
	}
	if inUse.Holder != first.Holder() {
		t.Fatalf("refusal names %+v, want %+v", inUse.Holder, first.Holder())
	}
}

func TestReleaseFreesTheLeaseAndItsRecord(t *testing.T) {
	file := filepath.Join(t.TempDir(), "journal.jsonl")
	l, err := Acquire(file)
	if err != nil {
		t.Fatal(err)
	}
	if held, err := IsHeld(file); err != nil || !held {
		t.Fatalf("IsHeld while leased = %v, %v", held, err)
	}
	if err := l.Release(); err != nil {
		t.Fatal(err)
	}
	if held, err := IsHeld(file); err != nil || held {
		t.Fatalf("IsHeld after release = %v, %v", held, err)
	}
	if _, ok := ReadHolder(file); ok {
		t.Fatal("holder record survived release")
	}
	again, err := Acquire(file)
	if err != nil {
		t.Fatalf("Acquire after release: %v", err)
	}
	again.Release()
}

// A symlinked directory must lead to the same lease as the real path, or
// two openers could each believe they own the file.
func TestAliasesShareOneLease(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	if err := os.Mkdir(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(root, "link")
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Fatal(err)
	}
	l, err := Acquire(filepath.Join(realDir, "journal.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release()
	var inUse *InUseError
	if _, err := Acquire(filepath.Join(linkDir, "journal.jsonl")); !errors.As(err, &inUse) {
		t.Fatalf("Acquire through symlink: got %v, want InUseError", err)
	}
}

// The release of one lease must not delete a record that names another
// holder: a successor that claimed the file in between would lose its name.
func TestReleaseKeepsAnotherHoldersRecord(t *testing.T) {
	file := filepath.Join(t.TempDir(), "journal.jsonl")
	l, err := Acquire(file)
	if err != nil {
		t.Fatal(err)
	}
	other := Holder{PID: l.Holder().PID + 1, Since: l.Holder().Since + 1}
	if err := writeRecord(l.recordPath, other); err != nil {
		t.Fatal(err)
	}
	if err := l.Release(); err != nil {
		t.Fatal(err)
	}
	if got, ok := ReadHolder(file); !ok || got != other {
		t.Fatalf("record after release = %+v, %v; want %+v kept", got, ok, other)
	}
}

func worktreeRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Clean(filepath.Join(wd, "..", "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "packages", "coding-agent", "src", "session", "session-lease.ts")); err != nil {
		t.Skipf("NeoPi sources not found from %s: %v", wd, err)
	}
	return root
}

// bunCommand runs a script against the real session-lease module with a
// temporary HOME and profile, so nothing of the owner's is read or written.
func bunCommand(t *testing.T, script string, args ...string) *exec.Cmd {
	t.Helper()
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("bun is not on PATH; the JS side of the lease is not exercised")
	}
	root := worktreeRoot(t)
	home := t.TempDir()
	scriptPath := filepath.Join(t.TempDir(), "lease-probe.ts")
	module := filepath.Join(root, "packages", "coding-agent", "src", "session", "session-lease.ts")
	body := strings.ReplaceAll(script, "__LEASE_MODULE__", module)
	if err := os.WriteFile(scriptPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bun, append([]string{scriptPath}, args...)...)
	cmd.Dir = filepath.Join(root, "packages", "coding-agent")
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"PI_CODING_AGENT_DIR=" + filepath.Join(home, "agent"),
		"XDG_STATE_HOME=" + filepath.Join(home, "state"),
		"XDG_DATA_HOME=" + filepath.Join(home, "data"),
		"XDG_CACHE_HOME=" + filepath.Join(home, "cache"),
		"XDG_CONFIG_HOME=" + filepath.Join(home, "config"),
	}
	return cmd
}

// NeoPi must refuse a journal the daemon has leased, and name the daemon.
func TestNeoPiRefusesAJournalLeasedByGo(t *testing.T) {
	const script = `
import { acquireSessionLease, SessionInUseError } from "__LEASE_MODULE__";
try {
	acquireSessionLease(process.argv[2]);
	console.log(JSON.stringify({ outcome: "acquired" }));
} catch (err) {
	if (err instanceof SessionInUseError) console.log(JSON.stringify({ outcome: "in_use", pid: err.pid, since: err.since }));
	else console.log(JSON.stringify({ outcome: "error", message: String(err) }));
}
`
	file := filepath.Join(t.TempDir(), "journal.jsonl")
	if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	l, err := Acquire(file)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release()

	out, err := bunCommand(t, script, file).Output()
	if err != nil {
		t.Fatalf("bun: %v\n%s", err, out)
	}
	var got struct {
		Outcome string `json:"outcome"`
		PID     int    `json:"pid"`
		Since   int64  `json:"since"`
		Message string `json:"message"`
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &got); err != nil {
		t.Fatalf("bun output %q: %v", out, err)
	}
	if got.Outcome != "in_use" {
		t.Fatalf("NeoPi outcome = %q (%s), want in_use", got.Outcome, got.Message)
	}
	if got.PID != l.Holder().PID || got.Since != l.Holder().Since {
		t.Fatalf("NeoPi named pid %d since %d, want %+v", got.PID, got.Since, l.Holder())
	}
}

// The daemon must refuse a journal a NeoPi process holds, and get the
// lease once that process is killed without a chance to clean up.
func TestGoRefusesAJournalLeasedByNeoPiUntilItDies(t *testing.T) {
	const script = `
import { acquireSessionLease } from "__LEASE_MODULE__";
acquireSessionLease(process.argv[2]);
console.log("leased");
await Bun.sleep(60_000);
`
	file := filepath.Join(t.TempDir(), "journal.jsonl")
	if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := bunCommand(t, script, file)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()

	ready := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(stdout).ReadString('\n')
		ready <- strings.TrimSpace(line)
	}()
	select {
	case line := <-ready:
		if line != "leased" {
			t.Fatalf("NeoPi did not take the lease: %q", line)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("NeoPi did not take the lease within 30s")
	}

	var inUse *InUseError
	if _, err := Acquire(file); !errors.As(err, &inUse) {
		t.Fatalf("Acquire while NeoPi holds the lease: got %v, want InUseError", err)
	}
	if inUse.Holder.PID != cmd.Process.Pid {
		t.Fatalf("refusal names pid %d, want NeoPi's pid %d", inUse.Holder.PID, cmd.Process.Pid)
	}

	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	l, err := Acquire(file)
	if err != nil {
		t.Fatalf("Acquire after NeoPi was killed: %v", err)
	}
	l.Release()
}

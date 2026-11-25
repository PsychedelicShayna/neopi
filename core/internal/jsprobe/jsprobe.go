// Package jsprobe runs small Bun scripts against the NeoPi sources in this
// worktree, for Go tests that check a contract with the JS engine. Every
// probe runs with a temporary HOME and profile and an otherwise empty
// environment, so nothing of the owner's is read or written.
package jsprobe

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Root returns the worktree root, or skips the test when the NeoPi sources
// are not beside the Go module.
func Root(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "packages", "coding-agent", "src", "cli.ts")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Skip("NeoPi sources not found above the test directory; JS contract not exercised")
		}
		dir = parent
	}
}

// Bun returns the bun executable, or skips the test when it is not on PATH.
func Bun(t *testing.T) string {
	t.Helper()
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("bun is not on PATH; JS contract not exercised")
	}
	return bun
}

// Env returns the environment every probe runs in: PATH, and a HOME and
// profile under a directory that is removed with the test.
func Env(t *testing.T) []string {
	t.Helper()
	home := t.TempDir()
	return []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"PI_CODING_AGENT_DIR=" + filepath.Join(home, "agent"),
		"XDG_STATE_HOME=" + filepath.Join(home, "state"),
		"XDG_DATA_HOME=" + filepath.Join(home, "data"),
		"XDG_CACHE_HOME=" + filepath.Join(home, "cache"),
		"XDG_CONFIG_HOME=" + filepath.Join(home, "config"),
	}
}

// Command prepares `bun <script> args...`. In the script, "@src/" is
// replaced by the absolute path of packages/coding-agent/src/. The test is
// skipped when bun is not on PATH.
func Command(t *testing.T, script string, args ...string) *exec.Cmd {
	t.Helper()
	bun := Bun(t)
	root := Root(t)
	src := filepath.Join(root, "packages", "coding-agent", "src") + string(filepath.Separator)
	scriptPath := filepath.Join(t.TempDir(), "probe.ts")
	if err := os.WriteFile(scriptPath, []byte(strings.ReplaceAll(script, "@src/", src)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bun, append([]string{scriptPath}, args...)...)
	cmd.Dir = filepath.Join(root, "packages", "coding-agent")
	cmd.Env = Env(t)
	return cmd
}

// LastLine runs the command and returns the last non-empty line of its
// standard output, which is where probes print their JSON result.
func LastLine(t *testing.T, cmd *exec.Cmd) string {
	t.Helper()
	out, err := cmd.Output()
	if err != nil {
		stderr := ""
		if exit, ok := err.(*exec.ExitError); ok {
			stderr = string(exit.Stderr)
		}
		t.Fatalf("bun probe failed: %v\nstdout: %s\nstderr: %s", err, out, stderr)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	return lines[len(lines)-1]
}

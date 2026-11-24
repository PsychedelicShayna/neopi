//go:build linux

// Package lease holds NeoPi's native session lease from Go.
//
// A NeoPi process refuses to write a session file another live process has
// leased (packages/coding-agent/src/session/session-lease.ts). neocored
// takes that same lease on every journal it owns, so an npi process pointed
// at a daemon journal answers "session in use" and does not append to it.
//
// On Linux the lease is not a file lock. It is an abstract Unix datagram
// socket bound to a name derived from the gate path
// (crates/natives/src/file_lock/{mod,linux}.rs): the kernel drops the
// binding when the holder exits, SIGKILL included. Beside the session file
// the holder publishes {pid, since} so a refused opener can name it; that
// record is advisory and the socket alone decides ownership.
package lease

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const (
	gateSeedHigh uint64 = 0x4f4d502d4c4f434b
	gateSeedLow  uint64 = 0x50492d46494c454c
)

// Holder is the advisory record published beside a leased session file.
type Holder struct {
	PID   int   `json:"pid"`
	Since int64 `json:"since"` // epoch milliseconds
}

// InUseError reports that another process holds the lease. Holder.PID is 0
// when the holder has not published a readable record.
type InUseError struct {
	SessionFile string
	Holder      Holder
}

func (e *InUseError) Error() string {
	if e.Holder.PID > 0 {
		return fmt.Sprintf("lease: %s is in use by pid %d", e.SessionFile, e.Holder.PID)
	}
	return fmt.Sprintf("lease: %s is in use by another process", e.SessionFile)
}

// Lease is a held session lease. It is released by Release or by process
// exit.
type Lease struct {
	conn       *net.UnixConn
	recordPath string
	holder     Holder
}

// CanonicalFile resolves the identity a session file is leased under: its
// real path, or for a file that does not exist yet, its directory's real
// path joined with its base name. Every alias of one file shares one lease.
func CanonicalFile(sessionFile string) (string, error) {
	abs, err := filepath.Abs(sessionFile)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err == nil {
		return real, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if _, statErr := os.Lstat(abs); statErr == nil {
		// A dangling symlink is not a fresh session path.
		return "", err
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(abs))
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, filepath.Base(abs)), nil
}

// RecordPath is the advisory holder record for a canonical session file:
// ".<basename>.lease" beside it.
func RecordPath(canonicalFile string) string {
	return filepath.Join(filepath.Dir(canonicalFile), "."+filepath.Base(canonicalFile)+".lease")
}

// gateName is the abstract socket name for a canonical session file.
func gateName(canonicalFile string) string {
	gatePath := []byte(RecordPath(canonicalFile) + ".os")
	return fmt.Sprintf("omp-file-lock-%016x%016x", xxh64(gatePath, gateSeedHigh), xxh64(gatePath, gateSeedLow))
}

func gateAddr(canonicalFile string) *net.UnixAddr {
	// A leading "@" makes Go bind the abstract name with its exact length,
	// which is the address Rust's SocketAddr::from_abstract_name produces.
	return &net.UnixAddr{Name: "@" + gateName(canonicalFile), Net: "unixgram"}
}

// Acquire takes the lease on sessionFile without blocking. It returns
// *InUseError when another process holds it.
func Acquire(sessionFile string) (*Lease, error) {
	key, err := CanonicalFile(sessionFile)
	if err != nil {
		return nil, err
	}
	recordPath := RecordPath(key)
	conn, err := net.ListenUnixgram("unixgram", gateAddr(key))
	if err != nil {
		if errors.Is(err, syscall.EADDRINUSE) {
			holder, _ := readRecord(recordPath)
			return nil, &InUseError{SessionFile: sessionFile, Holder: holder}
		}
		return nil, fmt.Errorf("lease: bind gate for %s: %w", sessionFile, err)
	}
	l := &Lease{
		conn:       conn,
		recordPath: recordPath,
		holder:     Holder{PID: os.Getpid(), Since: time.Now().UnixMilli()},
	}
	if err := writeRecord(recordPath, l.holder); err != nil {
		// Without the record a refused opener cannot name this daemon, and
		// the daemon's own recovery cannot tell its lease from a stranger's.
		_ = conn.Close()
		return nil, fmt.Errorf("lease: publish holder record for %s: %w", sessionFile, err)
	}
	return l, nil
}

// Holder reports the record this lease published.
func (l *Lease) Holder() Holder { return l.holder }

// Release gives the lease up. The holder record is removed only while it
// still names this lease, so a successor's record is never deleted.
func (l *Lease) Release() error {
	if l.conn == nil {
		return nil
	}
	if current, ok := readRecord(l.recordPath); ok && current == l.holder {
		_ = os.Remove(l.recordPath)
	}
	err := l.conn.Close()
	l.conn = nil
	return err
}

// IsHeld reports whether any process, this one included, holds the lease
// on sessionFile. It never takes the lease: connect(2) resolves a bound
// abstract name without binding it.
func IsHeld(sessionFile string) (bool, error) {
	key, err := CanonicalFile(sessionFile)
	if err != nil {
		return false, err
	}
	conn, err := net.DialUnix("unixgram", nil, gateAddr(key))
	if err != nil {
		if errors.Is(err, syscall.ECONNREFUSED) {
			return false, nil
		}
		return false, fmt.Errorf("lease: probe gate for %s: %w", sessionFile, err)
	}
	_ = conn.Close()
	return true, nil
}

// ReadHolder returns the advisory record beside sessionFile, if one is
// readable. It says who claimed the file last, not whether the lease is
// held; use IsHeld for that.
func ReadHolder(sessionFile string) (Holder, bool) {
	key, err := CanonicalFile(sessionFile)
	if err != nil {
		return Holder{}, false
	}
	return readRecord(RecordPath(key))
}

func readRecord(recordPath string) (Holder, bool) {
	data, err := os.ReadFile(recordPath)
	if err != nil {
		return Holder{}, false
	}
	var h Holder
	if err := json.Unmarshal(data, &h); err != nil || h.PID <= 0 {
		return Holder{}, false
	}
	return h, true
}

// writeRecord publishes the record by rename, so a concurrent reader never
// sees a partial one.
func writeRecord(recordPath string, h Holder) error {
	data, err := json.Marshal(h)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", recordPath, h.PID)
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, recordPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Package roomlog is the per-room append-only JSONL log. The room goroutine
// is the only appender; it assigns the monotonic Seq at append time. The
// fsync of a room row is the moment of publication for speech rows.
package roomlog

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// Event is one room log row. Kind is one of "post", "speech", "membership",
// "notice". Payload carries kind-specific fields as raw JSON so the spine
// does not need to interpret speech content.
type Event struct {
	Seq          int64           `json:"seq"`
	Kind         string          `json:"kind"`
	AgentID      string          `json:"agentId,omitempty"`
	Principal    string          `json:"principal,omitempty"`
	EntryID      string          `json:"entryId,omitempty"`      // speech: journal entry published
	OriginSeq    int64           `json:"originSeq,omitempty"`    // speech: room seq the turn answered
	MembershipID string          `json:"membershipId,omitempty"` // speech: author's stay
	Recovered    bool            `json:"recovered,omitempty"`
	ClientOpID   string          `json:"clientOpId,omitempty"` // post: idempotency
	PayloadHash  string          `json:"payloadHash,omitempty"`
	Timestamp    string          `json:"timestamp"`
	Payload      json.RawMessage `json:"payload,omitempty"`
}

// Log appends events to one room's file. Not safe for concurrent use; the
// room goroutine serializes appends.
type Log struct {
	path     string
	f        *os.File
	seq      int64
	size     int64
	err      error // poison, once set (a failed write or fsync)
	syncFile func(*os.File) error
}

func (l *Log) poison(err error) error {
	if l.err == nil {
		l.err = err
	}
	return l.err
}

// Err returns the poison error, if any.
func (l *Log) Err() error { return l.err }

// Open opens (creating if needed) a room log and recovers the last seq by
// scanning. A torn final line is an error: callers truncate first (see
// journal.TruncateTornTail semantics) — the room is damaged until then.
func Open(path string) (*Log, error) {
	return OpenWithSync(path, (*os.File).Sync)
}

// OpenWithSync is Open with an injected durability barrier. Production
// callers use Open; fault/concurrency tests inject a blocked or failing
// sync to prove no row becomes deliverable before that barrier succeeds.
func OpenWithSync(path string, syncFile func(*os.File) error) (*Log, error) {
	if syncFile == nil {
		return nil, errors.New("roomlog: nil durability barrier")
	}
	seq, size, err := scanSeq(path)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	return &Log{path: path, f: f, seq: seq, size: size, syncFile: syncFile}, nil
}

// Append assigns the next seq, writes the row and fsyncs before returning.
// Room appends are always fsynced in both journal sync modes: an
// acknowledged post and a publication must survive power loss. The seq
// advances only on success; any failure poisons the log, so a retry can
// never write the row twice.
func (l *Log) Append(ev Event) (Event, error) {
	if l.err != nil {
		return Event{}, l.err
	}
	ev.Seq = l.seq + 1
	line, err := marshalJSON(ev)
	if err != nil {
		return Event{}, err
	}
	line = append(line, '\n')
	n, err := l.f.Write(line)
	l.size += int64(n)
	if err != nil {
		return Event{}, l.poison(err)
	}
	if n != len(line) {
		return Event{}, l.poison(fmt.Errorf("roomlog: short write %d of %d bytes", n, len(line)))
	}
	if err := l.syncFile(l.f); err != nil {
		return Event{}, l.poison(err)
	}
	l.seq = ev.Seq
	return ev, nil
}

// marshalJSON marshals without HTML escaping, byte-compatible with
// JSON.stringify for the shapes core writes.
func marshalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// Seq returns the last assigned sequence (0 when empty).
func (l *Log) Seq() int64 { return l.seq }

// Close closes the file.
func (l *Log) Close() error { return l.f.Close() }

// Scan reads all complete rows of a room log. Bytes after the last newline
// are reported as torn and not parsed.
func Scan(path string) (events []Event, accepted int64, torn []byte, err error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, nil, nil
	}
	if err != nil {
		return nil, 0, nil, err
	}
	if len(data) == 0 {
		return nil, 0, nil, nil
	}
	lastNL := bytes.LastIndexByte(data, '\n')
	if lastNL < 0 {
		return nil, 0, data, fmt.Errorf("roomlog: %s has no complete line", path)
	}
	accepted = int64(lastNL + 1)
	if lastNL+1 < len(data) {
		torn = data[lastNL+1:]
	}
	lines := bytes.Split(data[:lastNL+1], []byte("\n"))
	lines = lines[:len(lines)-1]
	var prev int64
	for idx, line := range lines {
		lineNo := idx + 1
		var ev Event
		if err := json.Unmarshal(line, &ev); err != nil {
			return events, accepted, torn, fmt.Errorf("roomlog: %s line %d: %w", path, lineNo, err)
		}
		if ev.Seq != prev+1 {
			return events, accepted, torn, fmt.Errorf("roomlog: %s line %d: seq %d after %d (gap)", path, lineNo, ev.Seq, prev)
		}
		prev = ev.Seq
		events = append(events, ev)
	}
	return events, accepted, torn, nil
}

func scanSeq(path string) (int64, int64, error) {
	events, accepted, torn, err := Scan(path)
	if err != nil {
		return 0, 0, err
	}
	if len(torn) > 0 {
		return 0, 0, fmt.Errorf("roomlog: %s has a torn tail (%d bytes); room is damaged until repaired", path, len(torn))
	}
	if len(events) == 0 {
		return 0, accepted, nil
	}
	return events[len(events)-1].Seq, accepted, nil
}

// SyncDir fsyncs a directory (exported for daemon layout code creating
// room directories).
func SyncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// Package journal reads and writes NeoPi session journals in the existing
// JSONL format (title slot, session header, then entries). neocored is the
// only writer of daemon journals. The on-disk shapes mirror
// packages/coding-agent/src/session/session-entries.ts so that the JS loader
// reads Go-written files and vice versa.
package journal

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

// TitleSlotBytes is the fixed width of the first line, newline included.
const TitleSlotBytes = 256

// CurrentVersion is CURRENT_SESSION_VERSION in session-entries.ts.
const CurrentVersion = 3

// SyncMode selects fsync policy for appends.
type SyncMode int

const (
	// SyncFull fsyncs every appended line before it is acknowledged.
	SyncFull SyncMode = iota
	// SyncProcess writes without fsync; callers sync at their own boundaries
	// (turn start/end, room appends). Data survives a process kill through
	// the page cache but may be lost on power loss.
	SyncProcess
)

// MarshalJSON marshals without HTML escaping, byte-compatible with
// JSON.stringify for the shapes core writes. json.Marshal escapes <, >, &,
// which would change bytes and truncation points versus the JS writer.
func MarshalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// Header is the session header line (second line of the file, after the
// title slot). Fields mirror SessionHeader in session-entries.ts; Go must
// never rewrite a header from this struct — ScanResult keeps the raw line.
type Header struct {
	Type                   string   `json:"type"`
	Version                int      `json:"version"`
	ID                     string   `json:"id"`
	Title                  string   `json:"title,omitempty"`
	TitleSource            string   `json:"titleSource,omitempty"`
	Timestamp              string   `json:"timestamp"`
	Cwd                    string   `json:"cwd"`
	AdditionalDirectories  []string `json:"additionalDirectories,omitempty"`
	ParentSession          string   `json:"parentSession,omitempty"`
	ContinuationOf         string   `json:"continuationOf,omitempty"`
	PreviousSessionFiles   []string `json:"previousSessionFiles,omitempty"`
	ProviderPromptCacheKey string   `json:"providerPromptCacheKey,omitempty"`
	TaskPromptCacheKey     string   `json:"taskPromptCacheKey,omitempty"`
}

// TitleSlot is the fixed-width first line carrying the mutable title.
type TitleSlot struct {
	Type      string `json:"type"`
	V         int    `json:"v"`
	Title     string `json:"title"`
	Source    string `json:"source,omitempty"`
	UpdatedAt string `json:"updatedAt"`
	Pad       string `json:"pad"`
}

// Base is the structural part of an entry that Go interprets. Everything
// else in an entry is preserved as raw JSON.
type Base struct {
	Type      string  `json:"type"`
	ID        string  `json:"id"`
	ParentID  *string `json:"parentId"`
	Timestamp string  `json:"timestamp"`
}

// Scanned is one line of a journal with its structural fields decoded.
type Scanned struct {
	Offset int64
	Raw    []byte // single line, no trailing newline
	Base   Base
	// ActiveLeaf is set when the entry carries an activeLeafId field
	// (possibly JSON null, decoded as nil with ActiveLeafPresent true).
	ActiveLeaf        *string
	ActiveLeafPresent bool
}

// SerializeTitleSlot renders the fixed-width 256-byte title slot line,
// truncating the title by code points to fit, exactly as the JS
// serializeTitleSlot does (including its non-HTML-escaped JSON).
func SerializeTitleSlot(title, source, updatedAt string) ([]byte, error) {
	render := func(t, pad string) []byte {
		b, err := MarshalJSON(TitleSlot{Type: "title", V: 1, Title: t, Source: source, UpdatedAt: updatedAt, Pad: pad})
		if err != nil {
			return nil
		}
		return append(b, '\n')
	}
	runes := []rune(title)
	lo, hi, best := 0, len(runes), ""
	for lo <= hi {
		mid := (lo + hi) / 2
		cand := string(runes[:mid])
		if len(render(cand, "")) <= TitleSlotBytes {
			best, lo = cand, mid+1
		} else {
			hi = mid - 1
		}
	}
	unpadded := render(best, "")
	if unpadded == nil {
		return nil, errors.New("journal: title slot marshal failed")
	}
	pad := TitleSlotBytes - len(unpadded)
	if pad < 0 {
		return nil, errors.New("journal: title slot metadata exceeds fixed slot size")
	}
	line := render(best, strings.Repeat(" ", pad))
	if len(line) != TitleSlotBytes {
		return nil, fmt.Errorf("journal: title slot is %d bytes, want %d", len(line), TitleSlotBytes)
	}
	return line, nil
}

// Writer appends to one journal file. It is the only writer; it is not safe
// for concurrent use — the owning actor goroutine serializes appends.
//
// A failed write or fsync poisons the writer: every later operation returns
// the stored error. After a short write the file may hold a fragment with
// no newline, and after a failed fsync on Linux a later fsync can succeed
// without the data being durable; either way appending further would build
// on unknown state. The owning agent goes to a storage-failed state.
type Writer struct {
	path string
	f    *os.File
	mode SyncMode
	size int64
	err  error // poison, once set
}

func (w *Writer) poison(err error) error {
	if w.err == nil {
		w.err = err
	}
	return w.err
}

// Err returns the poison error, if any.
func (w *Writer) Err() error { return w.err }

// Create makes a new journal at path with the title slot and header lines,
// fsyncs the file and its directory, and returns an open Writer. It refuses
// to overwrite an existing file.
func Create(path string, hdr Header, title, titleSource string, mode SyncMode) (*Writer, error) {
	if hdr.Type == "" {
		hdr.Type = "session"
	}
	if hdr.Version == 0 {
		hdr.Version = CurrentVersion
	}
	slot, err := SerializeTitleSlot(title, titleSource, hdr.Timestamp)
	if err != nil {
		return nil, err
	}
	hdrLine, err := MarshalJSON(hdr)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	w := &Writer{path: path, f: f, mode: mode}
	body := append(append([]byte{}, slot...), append(hdrLine, '\n')...)
	if _, err := f.Write(body); err != nil {
		_ = f.Close()
		return nil, err
	}
	w.size = int64(len(body))
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return nil, err
	}
	if err := syncDir(filepath.Dir(path)); err != nil {
		_ = f.Close()
		return nil, err
	}
	return w, nil
}

// Open opens an existing journal for appends. It refuses a file whose last
// byte is not a newline, so nobody appends onto a torn tail by forgetting
// to scan first.
func Open(path string, mode SyncMode) (*Writer, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if st.Size() == 0 {
		_ = f.Close()
		return nil, fmt.Errorf("journal: %s is empty", path)
	}
	last := make([]byte, 1)
	if _, err := f.ReadAt(last, st.Size()-1); err != nil {
		_ = f.Close()
		return nil, err
	}
	if last[0] != '\n' {
		_ = f.Close()
		return nil, fmt.Errorf("journal: %s ends mid-line (torn tail); scan and truncate first", path)
	}
	return &Writer{path: path, f: f, mode: mode, size: st.Size()}, nil
}

// Append writes one entry line (JSON, no embedded newline) and returns its
// byte offset. Under SyncFull the line is fsynced before returning; nothing
// may be acted on from an entry before its Append has returned under
// SyncFull. Any failure poisons the writer.
func (w *Writer) Append(raw []byte) (int64, error) {
	if w.err != nil {
		return 0, w.err
	}
	if len(raw) == 0 || bytes.IndexByte(raw, '\n') >= 0 {
		return 0, errors.New("journal: entry must be a single line")
	}
	if !json.Valid(raw) {
		return 0, errors.New("journal: entry is not valid JSON")
	}
	off := w.size
	line := append(append([]byte{}, raw...), '\n')
	n, err := w.f.Write(line)
	w.size += int64(n)
	if err != nil {
		return 0, w.poison(err)
	}
	if n != len(line) {
		return 0, w.poison(fmt.Errorf("journal: short write %d of %d bytes", n, len(line)))
	}
	if w.mode == SyncFull {
		if err := w.f.Sync(); err != nil {
			return 0, w.poison(err)
		}
	}
	return off, nil
}

// Sync fsyncs the journal regardless of mode (turn boundaries under
// SyncProcess). A failure poisons the writer.
func (w *Writer) Sync() error {
	if w.err != nil {
		return w.err
	}
	if err := w.f.Sync(); err != nil {
		return w.poison(err)
	}
	return nil
}

// Size reports bytes written so far (including any fragment of a failed
// write, which is visible in the file even though the writer is poisoned).
func (w *Writer) Size() int64 { return w.size }

// SetTitle rewrites the fixed-width title slot in place and fsyncs. It uses
// a short-lived handle because the append handle is O_APPEND, on which
// positional writes are invalid.
func (w *Writer) SetTitle(title, source, updatedAt string) error {
	if w.err != nil {
		return w.err
	}
	slot, err := SerializeTitleSlot(title, source, updatedAt)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(w.path, os.O_WRONLY, 0o600)
	if err != nil {
		return w.poison(err)
	}
	defer f.Close()
	if _, err := f.WriteAt(slot, 0); err != nil {
		return w.poison(err)
	}
	if err := f.Sync(); err != nil {
		return w.poison(err)
	}
	return nil
}

// Close closes the file.
func (w *Writer) Close() error { return w.f.Close() }

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// ScanResult is the parsed view of a journal file.
type ScanResult struct {
	Header         Header
	HeaderRaw      []byte // the header line verbatim; never rewrite from Header
	Title          string
	Entries        []Scanned // entry lines after title slot and header
	AcceptedLength int64     // bytes up to and including the last newline
	TornTail       []byte    // bytes after the last newline, if any
}

// Leaf returns the active leaf entry id per the format rule: the last
// physical entry, honoring an explicit activeLeafId when present. When the
// selected id is not in the file, it falls back to the newest entry that
// selects itself (resolveSessionLeafId, session-entries.ts).
func (r *ScanResult) Leaf() string {
	if len(r.Entries) == 0 {
		return ""
	}
	ids := make(map[string]bool, len(r.Entries))
	for _, e := range r.Entries {
		ids[e.Base.ID] = true
	}
	implied := func(e Scanned) string {
		if e.ActiveLeafPresent {
			if e.ActiveLeaf == nil {
				return ""
			}
			return *e.ActiveLeaf
		}
		return e.Base.ID
	}
	leaf := implied(r.Entries[len(r.Entries)-1])
	if leaf == "" || ids[leaf] {
		return leaf
	}
	for i := len(r.Entries) - 1; i >= 0; i-- {
		if implied(r.Entries[i]) == r.Entries[i].Base.ID {
			return r.Entries[i].Base.ID
		}
	}
	return r.Entries[len(r.Entries)-1].Base.ID
}

// Scan parses a journal file. A line that does not parse before the
// accepted length is damage and reported as an error; bytes after the last
// newline are returned as TornTail, never parsed silently. Lines are split
// directly on newlines (no scanner size cap: entries may carry inline
// images larger than any fixed buffer).
func Scan(path string) (*ScanResult, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	res := &ScanResult{}
	lastNL := bytes.LastIndexByte(data, '\n')
	if lastNL < 0 {
		res.TornTail = data
		return res, fmt.Errorf("journal: %s has no complete line", path)
	}
	res.AcceptedLength = int64(lastNL + 1)
	if lastNL+1 < len(data) {
		res.TornTail = data[lastNL+1:]
	}
	lines := bytes.Split(data[:lastNL+1], []byte("\n"))
	// Split keeps a final empty element after the trailing newline.
	lines = lines[:len(lines)-1]
	var off int64
	for idx, line := range lines {
		lineNo := idx + 1
		cur := off
		off += int64(len(line) + 1)
		if lineNo == 1 {
			var slot TitleSlot
			if err := json.Unmarshal(line, &slot); err == nil && slot.Type == "title" {
				res.Title = slot.Title
				continue
			}
			// Legacy files may start directly with the header; fall through.
		}
		var probe struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(line, &probe); err != nil {
			return res, fmt.Errorf("journal: %s line %d does not parse: %w", path, lineNo, err)
		}
		if probe.Type == "session" {
			res.HeaderRaw = append([]byte{}, line...)
			if err := json.Unmarshal(line, &res.Header); err != nil {
				return res, fmt.Errorf("journal: %s bad header: %w", path, err)
			}
			continue
		}
		e, err := scanEntry(line, cur)
		if err != nil {
			return res, fmt.Errorf("journal: %s line %d: %w", path, lineNo, err)
		}
		res.Entries = append(res.Entries, e)
	}
	return res, nil
}

func scanEntry(line []byte, off int64) (Scanned, error) {
	var e Scanned
	e.Offset = off
	e.Raw = line
	if err := json.Unmarshal(line, &e.Base); err != nil {
		return e, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(line, &fields); err == nil {
		if v, ok := fields["activeLeafId"]; ok {
			e.ActiveLeafPresent = true
			if string(v) != "null" {
				var s string
				if err := json.Unmarshal(v, &s); err == nil {
					e.ActiveLeaf = &s
				}
			}
		}
	}
	return e, nil
}

// TruncateTornTail moves bytes after the last newline to a uniquely named
// sidecar file beside the journal and truncates the journal to its accepted
// length. Order: write sidecar, fsync it, truncate the journal, fsync the
// journal, fsync the directory. Nothing may have been acted on from the
// fragment: callers only act on fsynced entries.
func TruncateTornTail(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	lastNL := bytes.LastIndexByte(data, '\n')
	cut := lastNL + 1 // zero when the entire file is an uncommitted fragment
	if cut == len(data) {
		return nil
	}
	frag := data[cut:]
	sidecar := fmt.Sprintf("%s.torn.%d", path, time.Now().UnixNano())
	sf, err := os.OpenFile(sidecar, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := sf.Write(frag); err != nil {
		_ = sf.Close()
		return err
	}
	if err := sf.Sync(); err != nil {
		_ = sf.Close()
		return err
	}
	if err := sf.Close(); err != nil {
		return err
	}
	if err := os.Truncate(path, int64(cut)); err != nil {
		return err
	}
	jf, err := os.OpenFile(path, os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err := jf.Sync(); err != nil {
		_ = jf.Close()
		return err
	}
	if err := jf.Close(); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// ValidTitleRunes reports whether s is valid UTF-8 (slot accounting is in
// bytes; this guards callers handing arbitrary bytes as a title).
func ValidTitleRunes(s string) bool { return utf8.ValidString(s) }

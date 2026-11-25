package journal

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func testHeader() Header {
	return Header{ID: "sess-1", Timestamp: "2026-11-24T00:00:00.000Z", Cwd: "/tmp/work"}
}

func TestTitleSlotWidth(t *testing.T) {
	for _, title := range []string{"", "hello", string(make([]rune, 0)) + "a very long title that will not fit in two hundred and fifty six bytes no matter how it is padded so it must be truncated by code points rather than bytes to stay valid UTF-8 everywhere"} {
		slot, err := SerializeTitleSlot(title, "user", "2026-11-24T00:00:00.000Z")
		if err != nil {
			t.Fatal(err)
		}
		if len(slot) != TitleSlotBytes {
			t.Fatalf("slot for %q is %d bytes, want %d", title, len(slot), TitleSlotBytes)
		}
		if slot[len(slot)-1] != '\n' {
			t.Fatal("slot does not end in newline")
		}
		var parsed TitleSlot
		if err := json.Unmarshal(slot, &parsed); err != nil {
			t.Fatalf("slot does not parse: %v", err)
		}
	}
}

func TestCreateAppendScanLeaf(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "journal.jsonl")
	w, err := Create(path, testHeader(), "my title", "user", SyncFull)
	if err != nil {
		t.Fatal(err)
	}
	entries := []string{
		`{"type":"message","id":"e1","parentId":null,"timestamp":"2026-11-24T00:00:01.000Z","message":{"role":"user","content":"hi"}}`,
		`{"type":"custom","id":"e2","parentId":"e1","timestamp":"2026-11-24T00:00:02.000Z","customType":"neocore.turn","data":{"roomId":"r1"}}`,
		`{"type":"message","id":"e3","parentId":"e2","timestamp":"2026-11-24T00:00:03.000Z","message":{"role":"assistant","content":[]},"activeLeafId":"e1"}`,
	}
	for _, e := range entries {
		if _, err := w.Append([]byte(e)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	res, err := Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if res.Header.ID != "sess-1" || res.Header.Version != CurrentVersion {
		t.Fatalf("header = %+v", res.Header)
	}
	if res.Title != "my title" {
		t.Fatalf("title = %q", res.Title)
	}
	if len(res.Entries) != 3 {
		t.Fatalf("entries = %d, want 3", len(res.Entries))
	}
	// e3 was written off-branch and pins the leaf back to e1.
	if got := res.Leaf(); got != "e1" {
		t.Fatalf("leaf = %q, want e1", got)
	}
	if len(res.TornTail) != 0 {
		t.Fatalf("unexpected torn tail %q", res.TornTail)
	}
}

func TestTornTail(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "journal.jsonl")
	w, err := Create(path, testHeader(), "", "", SyncFull)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Append([]byte(`{"type":"message","id":"e1","parentId":null,"timestamp":"t","message":{"role":"user","content":"x"}}`)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	// Simulate a crash mid-append: partial line, no newline.
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"type":"message","id":"e2","par`); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	res, err := Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 1 {
		t.Fatalf("entries = %d, want 1", len(res.Entries))
	}
	if len(res.TornTail) == 0 {
		t.Fatal("expected torn tail")
	}
	if err := TruncateTornTail(path); err != nil {
		t.Fatal(err)
	}
	sidecars, _ := filepath.Glob(path + ".torn.*")
	if len(sidecars) != 1 {
		t.Fatalf("sidecars = %v, want exactly one unique .torn.* file", sidecars)
	}
	res, err = Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.TornTail) != 0 || res.Leaf() != "e1" {
		t.Fatalf("after truncate: tail=%q leaf=%q", res.TornTail, res.Leaf())
	}
}

func TestSetTitleInPlace(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "journal.jsonl")
	w, err := Create(path, testHeader(), "old", "auto", SyncFull)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Append([]byte(`{"type":"message","id":"e1","parentId":null,"timestamp":"t","message":{"role":"user","content":"x"}}`)); err != nil {
		t.Fatal(err)
	}
	before := w.Size()
	if err := w.SetTitle("new title", "user", "2026-11-24T00:01:00.000Z"); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	res, err := Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if res.Title != "new title" {
		t.Fatalf("title = %q", res.Title)
	}
	if res.AcceptedLength != before {
		t.Fatalf("size changed by title rewrite: %d -> %d", before, res.AcceptedLength)
	}
}

func TestTruncateEntireFileFragment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "first-append.jsonl")
	fragment := []byte(`{"unfinished-first-record":`)
	if err := os.WriteFile(path, fragment, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := TruncateTornTail(path); err != nil {
		t.Fatal(err)
	}
	remaining, err := os.ReadFile(path)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("first-record tail left %q (%v)", remaining, err)
	}
	sidecars, _ := filepath.Glob(path + ".torn.*")
	if len(sidecars) != 1 {
		t.Fatalf("sidecars = %v, want one", sidecars)
	}
	preserved, err := os.ReadFile(sidecars[0])
	if err != nil || string(preserved) != string(fragment) {
		t.Fatalf("fragment evidence changed: %q (%v)", preserved, err)
	}
}

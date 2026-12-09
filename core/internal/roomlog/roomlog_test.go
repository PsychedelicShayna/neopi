package roomlog

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestAppendSeqAndReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "room.jsonl")
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	e1, err := l.Append(Event{Kind: "post", Principal: "op", ClientOpID: "c1", PayloadHash: "h1", Timestamp: "t1", Payload: json.RawMessage(`{"text":"hi"}`)})
	if err != nil {
		t.Fatal(err)
	}
	e2, err := l.Append(Event{Kind: "speech", AgentID: "a1", EntryID: "e9", OriginSeq: e1.Seq, Timestamp: "t2", Payload: json.RawMessage(`{"text":"hello"}`)})
	if err != nil {
		t.Fatal(err)
	}
	if e1.Seq != 1 || e2.Seq != 2 {
		t.Fatalf("seqs = %d,%d want 1,2", e1.Seq, e2.Seq)
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	l2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	if l2.Seq() != 2 {
		t.Fatalf("reopened seq = %d, want 2", l2.Seq())
	}
	events, _, torn, err := Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || len(torn) != 0 {
		t.Fatalf("events=%d torn=%q", len(events), torn)
	}
}

func TestScanGapAndTorn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "room.jsonl")
	body := "{\"seq\":1,\"kind\":\"post\",\"timestamp\":\"t\"}\n{\"seq\":3,\"kind\":\"post\",\"timestamp\":\"t\"}\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := Scan(path); err == nil {
		t.Fatal("expected seq gap error")
	}
	body = "{\"seq\":1,\"kind\":\"post\",\"timestamp\":\"t\"}\n{\"seq\":2,\"kind\":\"po"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	events, _, torn, err := Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || len(torn) == 0 {
		t.Fatalf("events=%d torn=%q", len(events), torn)
	}
	if _, err := Open(path); err == nil {
		t.Fatal("expected torn tail to refuse Open")
	}
}

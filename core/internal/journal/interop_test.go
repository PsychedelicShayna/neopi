package journal

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"neocore/internal/jsprobe"
)

// These tests hold the format contract with the JS engine: a journal Go
// writes must load and continue in NeoPi's own SessionManager, and a file
// NeoPi writes must scan in Go to the same entries, leaf and title.

const goTitle = "Go <made> & co: 路径"

func entryLine(t *testing.T, id string, parent *string, body map[string]any) []byte {
	t.Helper()
	fields := map[string]any{"id": id, "parentId": parent, "timestamp": "2026-01-02T03:04:05.000Z"}
	for k, v := range body {
		fields[k] = v
	}
	line, err := MarshalJSON(fields)
	if err != nil {
		t.Fatal(err)
	}
	return line
}

// writeGoJournal creates a three-entry journal the way neocored would.
func writeGoJournal(t *testing.T, dir string) (path string, ids []string) {
	t.Helper()
	path = filepath.Join(dir, "journal.jsonl")
	w, err := Create(path, Header{
		ID:        "11111111-2222-7333-8444-555555555555",
		Timestamp: "2026-01-02T03:04:05.000Z",
		Cwd:       dir,
	}, goTitle, "user", SyncFull)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	ids = []string{"aaaa0001", "aaaa0002", "aaaa0003"}
	usage := map[string]any{
		"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 2,
		"cost": map[string]any{"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0},
	}
	lines := [][]byte{
		entryLine(t, ids[0], nil, map[string]any{"type": "message", "message": map[string]any{
			"role": "user", "content": "is 1 < 2 && 3 > 2?", "timestamp": 1700000000000,
		}}),
		entryLine(t, ids[1], new(ids[0]), map[string]any{"type": "message", "message": map[string]any{
			"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "yes"}},
			"api": "openai-completions", "provider": "test", "model": "m", "usage": usage,
			"stopReason": "stop", "timestamp": 1700000000001,
		}}),
		entryLine(t, ids[2], new(ids[1]), map[string]any{
			"type": "custom", "customType": "neocore.turn", "data": map[string]any{"room": "r1"},
		}),
	}
	for _, line := range lines {
		if _, err := w.Append(line); err != nil {
			t.Fatal(err)
		}
	}
	return path, ids
}

func TestGoWrittenJournalLoadsInNeoPi(t *testing.T) {
	const script = `
import { SessionManager } from "@src/session/session-manager.ts";
const m = await SessionManager.openReadOnly(process.argv[2]);
console.log(JSON.stringify({
	ids: m.getEntries().map(entry => entry.id),
	leaf: m.getLeafId(),
	sessionId: m.getSessionId(),
	name: m.getSessionName() ?? null,
	userText: m.getEntries()[0]?.message?.content ?? null,
}));
`
	path, ids := writeGoJournal(t, t.TempDir())
	var got struct {
		IDs       []string `json:"ids"`
		Leaf      string   `json:"leaf"`
		SessionID string   `json:"sessionId"`
		Name      *string  `json:"name"`
		UserText  string   `json:"userText"`
	}
	out := jsprobe.LastLine(t, jsprobe.Command(t, script, path))
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("probe output %q: %v", out, err)
	}
	if !reflect.DeepEqual(got.IDs, ids) {
		t.Errorf("NeoPi loaded entries %v, want %v", got.IDs, ids)
	}
	if got.Leaf != ids[2] {
		t.Errorf("NeoPi leaf = %q, want %q", got.Leaf, ids[2])
	}
	if got.SessionID != "11111111-2222-7333-8444-555555555555" {
		t.Errorf("NeoPi session id = %q", got.SessionID)
	}
	if got.Name == nil || *got.Name != goTitle {
		t.Errorf("NeoPi title = %v, want %q", got.Name, goTitle)
	}
	if got.UserText != "is 1 < 2 && 3 > 2?" {
		t.Errorf("NeoPi user text = %q", got.UserText)
	}
}

// Resuming under `npic -i` appends to a Go-written file. NeoPi must extend
// it, not rewrite what Go wrote, and Go must read the result.
func TestNeoPiContinuesAGoWrittenJournal(t *testing.T) {
	const script = `
import { SessionManager } from "@src/session/session-manager.ts";
import * as path from "node:path";
const file = process.argv[2];
const m = await SessionManager.open(file, path.dirname(file));
const id = m.appendMessage({ role: "user", content: "from NeoPi", timestamp: 1700000000002 });
await m.flush();
const leaf = m.getLeafId();
await m.close();
console.log(JSON.stringify({ id, leaf }));
`
	path, ids := writeGoJournal(t, t.TempDir())
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		ID   string `json:"id"`
		Leaf string `json:"leaf"`
	}
	out := jsprobe.LastLine(t, jsprobe.Command(t, script, path))
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("probe output %q: %v", out, err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(after, before) {
		t.Fatalf("NeoPi rewrote bytes Go had written (%d bytes before, %d after)", len(before), len(after))
	}
	res, err := Scan(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.TornTail) != 0 {
		t.Fatalf("torn tail after NeoPi append: %q", res.TornTail)
	}
	if len(res.Entries) != len(ids)+1 {
		t.Fatalf("Go scanned %d entries, want %d", len(res.Entries), len(ids)+1)
	}
	last := res.Entries[len(res.Entries)-1]
	if last.Base.ID != got.ID || last.Base.ParentID == nil || *last.Base.ParentID != ids[2] {
		t.Errorf("appended entry id %q parent %v; want id %q parent %q", last.Base.ID, last.Base.ParentID, got.ID, ids[2])
	}
	if res.Leaf() != got.Leaf {
		t.Errorf("Go leaf = %q, NeoPi leaf = %q", res.Leaf(), got.Leaf)
	}
}

func TestNeoPiWrittenJournalScansInGo(t *testing.T) {
	const script = `
import { SessionManager } from "@src/session/session-manager.ts";
const [dir, title] = process.argv.slice(2);
const m = SessionManager.create(dir, dir);
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const ids = [
	m.appendMessage({ role: "user", content: "a <b> & c", timestamp: 1700000000000 }),
	m.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], api: "openai-completions", provider: "test", model: "m", usage, stopReason: "stop", timestamp: 1700000000001 }),
	m.appendCustomEntry("probe", { n: 1 }),
];
await m.setSessionName(title, "user");
await m.flush();
const result = { file: m.getSessionFile(), sessionId: m.getSessionId(), ids, leaf: m.getLeafId(), name: m.getSessionName() ?? null };
await m.close();
console.log(JSON.stringify(result));
`
	for _, tc := range []struct{ name, title string }{
		{"short title", "Tïtle <a&b> 路径"},
		// Longer than the slot holds: both writers must cut at the same code point.
		{"truncated title", strings.Repeat("é<&>路", 80)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got struct {
				File      string   `json:"file"`
				SessionID string   `json:"sessionId"`
				IDs       []string `json:"ids"`
				Leaf      string   `json:"leaf"`
				Name      string   `json:"name"`
			}
			out := jsprobe.LastLine(t, jsprobe.Command(t, script, t.TempDir(), tc.title))
			if err := json.Unmarshal([]byte(out), &got); err != nil {
				t.Fatalf("probe output %q: %v", out, err)
			}
			res, err := Scan(got.File)
			if err != nil {
				t.Fatal(err)
			}
			var scanned []string
			for _, e := range res.Entries {
				scanned = append(scanned, e.Base.ID)
			}
			// NeoPi may add entries of its own (a title change); the ones the
			// probe appended must be present in order.
			if !containsInOrder(scanned, got.IDs) {
				t.Errorf("Go scanned %v, want %v in order", scanned, got.IDs)
			}
			if res.Header.ID != got.SessionID {
				t.Errorf("Go header id = %q, NeoPi = %q", res.Header.ID, got.SessionID)
			}
			if res.Leaf() != got.Leaf {
				t.Errorf("Go leaf = %q, NeoPi leaf = %q", res.Leaf(), got.Leaf)
			}

			data, err := os.ReadFile(got.File)
			if err != nil {
				t.Fatal(err)
			}
			if len(data) < TitleSlotBytes {
				t.Fatalf("file is %d bytes, shorter than the title slot", len(data))
			}
			jsSlot := data[:TitleSlotBytes]
			var slot TitleSlot
			if err := json.Unmarshal(jsSlot, &slot); err != nil {
				t.Fatalf("NeoPi title slot does not parse: %v", err)
			}
			if res.Title != slot.Title {
				t.Errorf("Go title = %q, slot holds %q", res.Title, slot.Title)
			}
			// Serialize the title NeoPi was given, not the one it stored, so
			// truncation is exercised on the Go side too.
			goSlot, err := SerializeTitleSlot(got.Name, slot.Source, slot.UpdatedAt)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(goSlot, jsSlot) {
				t.Errorf("title slot bytes differ\n go: %q\n js: %q", goSlot, jsSlot)
			}
		})
	}
}

func containsInOrder(haystack, needles []string) bool {
	i := 0
	for _, h := range haystack {
		if i < len(needles) && h == needles[i] {
			i++
		}
	}
	return i == len(needles)
}

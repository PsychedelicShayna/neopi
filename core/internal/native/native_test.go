package native

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"neocore/internal/journal"
	"neocore/internal/modelport"
)

func scannedEntry(id, parentID, typ string, fields map[string]any) journal.Scanned {
	obj := map[string]any{
		"type":      typ,
		"id":        id,
		"timestamp": "2026-11-24T00:00:00.000Z",
	}
	if parentID == "" {
		obj["parentId"] = nil
	} else {
		obj["parentId"] = parentID
	}
	for k, v := range fields {
		obj[k] = v
	}
	raw, err := json.Marshal(obj)
	if err != nil {
		panic(err)
	}
	var parent *string
	if parentID != "" {
		p := parentID
		parent = &p
	}
	return journal.Scanned{
		Raw: raw,
		Base: journal.Base{
			Type: typ, ID: id, ParentID: parent, Timestamp: "2026-11-24T00:00:00.000Z",
		},
	}
}

func userEntry(id, parentID, text string) journal.Scanned {
	return scannedEntry(id, parentID, "message", map[string]any{
		"message": map[string]any{"role": "user", "content": text},
	})
}

func assistantEntry(id, parentID string, message json.RawMessage) journal.Scanned {
	return scannedEntry(id, parentID, "message", map[string]any{"message": message})
}

func messageTexts(t *testing.T, body []byte) []string {
	t.Helper()
	var req struct {
		Context struct {
			SystemPrompt []string `json:"systemPrompt"`
			Messages     []struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
		} `json:"context"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		t.Fatal(err)
	}
	out := make([]string, 0, len(req.Context.Messages))
	for _, msg := range req.Context.Messages {
		var text string
		if err := json.Unmarshal(msg.Content, &text); err == nil {
			out = append(out, msg.Role+":"+text)
			continue
		}
		var blocks []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if err := json.Unmarshal(msg.Content, &blocks); err != nil {
			t.Fatal(err)
		}
		parts := make([]string, 0, len(blocks))
		for _, block := range blocks {
			if block.Type == "text" {
				parts = append(parts, block.Text)
			}
		}
		out = append(out, msg.Role+":"+strings.Join(parts, ""))
	}
	return out
}

func TestStepTwoTurnsSecondRequestContainsExchange(t *testing.T) {
	port := &modelport.Scripted{Replies: [][]modelport.Event{
		modelport.TextReply("first answer"),
		modelport.TextReply("second answer"),
	}}
	engine := &Engine{Port: port, ModelID: "test-model", SystemPrompt: "Be terse."}

	u1 := userEntry("u1", "", "first question")
	first, err := engine.Step(context.Background(), &journal.ScanResult{Entries: []journal.Scanned{u1}})
	if err != nil {
		t.Fatal(err)
	}
	if first.Failure != nil || len(first.Texts) != 1 || first.Texts[0] != "first answer" {
		t.Fatalf("first result = %+v", first)
	}

	a1 := assistantEntry("a1", "u1", first.Message)
	u2 := userEntry("u2", "a1", "second question")
	second, err := engine.Step(context.Background(), &journal.ScanResult{Entries: []journal.Scanned{u1, a1, u2}})
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Texts) != 1 || second.Texts[0] != "second answer" {
		t.Fatalf("second result = %+v", second)
	}
	requests := port.Requests()
	if len(requests) != 2 {
		t.Fatalf("requests = %d, want 2", len(requests))
	}
	got := messageTexts(t, requests[1])
	want := []string{"user:first question", "assistant:first answer", "user:second question"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("second request messages = %v, want %v", got, want)
	}
}

func TestStepCancelMidStreamJournalsNothing(t *testing.T) {
	gate := make(chan struct{})
	port := &modelport.Scripted{Gate: gate, Replies: [][]modelport.Event{modelport.TextReply("never delivered")}}
	engine := &Engine{Port: port, ModelID: "test-model"}
	ctx, cancel := context.WithCancel(context.Background())
	resultCh := make(chan struct {
		result Result
		err    error
	}, 1)
	go func() {
		result, err := engine.Step(ctx, &journal.ScanResult{Entries: []journal.Scanned{userEntry("u1", "", "hello")}})
		resultCh <- struct {
			result Result
			err    error
		}{result, err}
	}()

	// Let Step reach the gated first Next call, then cancel.
	time.Sleep(25 * time.Millisecond)
	cancel()
	select {
	case got := <-resultCh:
		if !errors.Is(got.err, context.Canceled) {
			t.Fatalf("cancel error = %v, want context.Canceled", got.err)
		}
		if len(got.result.Message) != 0 {
			t.Fatalf("cancelled result has a journalable message: %s", got.result.Message)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled step did not return")
	}
}

func TestStepBrokenStreamReturnsNoMessage(t *testing.T) {
	port := &modelport.Scripted{Replies: [][]modelport.Event{{
		{Type: modelport.EventStart},
		{Type: modelport.EventTextStart},
		{Type: modelport.EventTextDelta, Delta: "partial"},
	}}}
	engine := &Engine{Port: port, ModelID: "test-model"}
	result, err := engine.Step(context.Background(), &journal.ScanResult{
		Entries: []journal.Scanned{userEntry("u1", "", "hello")},
	})
	if err == nil {
		t.Fatal("broken stream returned no error")
	}
	if len(result.Message) != 0 {
		t.Fatalf("broken stream produced a journalable message: %s", result.Message)
	}
	if len(result.Preview) != 1 || result.Preview[0] != "partial" {
		t.Fatalf("preview = %v, want [partial]", result.Preview)
	}
}

func TestStepTerminalErrorCarriesUsage(t *testing.T) {
	usage := json.RawMessage(`{"input":11,"output":0,"totalTokens":11}`)
	port := &modelport.Scripted{Replies: [][]modelport.Event{{
		{Type: modelport.EventStart},
		{Type: modelport.EventError, Failure: &modelport.Failure{
			Class: modelport.ClassUsageLimit, Text: "quota", Usage: usage,
		}},
	}}}
	engine := &Engine{Port: port, ModelID: "test-model"}
	result, err := engine.Step(context.Background(), &journal.ScanResult{
		Entries: []journal.Scanned{userEntry("u1", "", "hello")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Failure == nil || result.Failure.Class != modelport.ClassUsageLimit {
		t.Fatalf("failure = %+v", result.Failure)
	}
	if string(result.Usage) != string(usage) {
		t.Fatalf("usage = %s, want %s", result.Usage, usage)
	}
	if len(result.Message) != 0 {
		t.Fatalf("terminal error produced a message: %s", result.Message)
	}
}

func TestReconstructCompactionResetAndUnsupportedEntries(t *testing.T) {
	old := userEntry("old", "", "old question")
	kept := userEntry("kept", "old", "kept question")
	compaction := scannedEntry("c1", "kept", "compaction", map[string]any{
		"summary": "earlier summary", "firstKeptEntryId": "kept", "tokensBefore": 123,
	})
	after := userEntry("after", "c1", "after question")
	messages, err := Reconstruct(&journal.ScanResult{Entries: []journal.Scanned{old, kept, compaction, after}})
	if err != nil {
		t.Fatal(err)
	}
	converted, err := ConvertMessages(messages)
	if err != nil {
		t.Fatal(err)
	}
	// ConvertMessages is tested through BuildRequest below; here require the
	// summary to be first and the pre-compaction question to be absent.
	body, err := (&Engine{ModelID: "m"}).BuildRequest(messages)
	if err != nil {
		t.Fatal(err)
	}
	_ = converted
	texts := messageTexts(t, body)
	want := []string{"user:earlier summary", "user:kept question", "user:after question"}
	if strings.Join(texts, "|") != strings.Join(want, "|") {
		t.Fatalf("compacted messages = %v, want %v", texts, want)
	}

	reset := scannedEntry("reset", "after", "reset_boundary", nil)
	fresh := userEntry("fresh", "reset", "fresh question")
	messages, err = Reconstruct(&journal.ScanResult{Entries: []journal.Scanned{old, kept, compaction, after, reset, fresh}})
	if err != nil {
		t.Fatal(err)
	}
	body, err = (&Engine{ModelID: "m"}).BuildRequest(messages)
	if err != nil {
		t.Fatal(err)
	}
	if got := messageTexts(t, body); len(got) != 1 || got[0] != "user:fresh question" {
		t.Fatalf("reset messages = %v, want only fresh question", got)
	}

	unknown := scannedEntry("x1", "", "mystery_entry", nil)
	_, err = Reconstruct(&journal.ScanResult{Entries: []journal.Scanned{unknown}})
	var unsupported *UnsupportedError
	if !errors.As(err, &unsupported) {
		t.Fatalf("unknown entry error = %v, want UnsupportedError", err)
	}
	if unsupported.EntryID != "x1" || unsupported.EntryType != "mystery_entry" {
		t.Fatalf("unsupported = %+v", unsupported)
	}
}

func TestStepRejectsMalformedTerminalEvents(t *testing.T) {
	scan := &journal.ScanResult{Entries: []journal.Scanned{userEntry("u1", "", "hello")}}
	tests := []struct {
		name   string
		events []modelport.Event
	}{
		{
			name:   "error without failure details",
			events: []modelport.Event{{Type: modelport.EventError}},
		},
		{
			name: "done with non-assistant message",
			events: []modelport.Event{{
				Type:    modelport.EventDone,
				Message: json.RawMessage(`{"role":"user","content":[{"type":"text","text":"not an assistant reply"}]}`),
			}},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			engine := &Engine{Port: &modelport.Scripted{Replies: [][]modelport.Event{tc.events}}, ModelID: "m"}
			result, err := engine.Step(context.Background(), scan)
			if err == nil {
				t.Fatal("malformed terminal event returned no error")
			}
			if len(result.Message) != 0 {
				t.Fatalf("malformed terminal event produced a journalable message: %s", result.Message)
			}
		})
	}
}

func TestReconstructUsesOnlyActiveBranch(t *testing.T) {
	root := userEntry("root", "", "root question")
	main := userEntry("main", "root", "main question")
	sibling := userEntry("sibling", "root", "sibling question")
	leaf := userEntry("leaf", "main", "leaf question")
	messages, err := Reconstruct(&journal.ScanResult{Entries: []journal.Scanned{root, main, sibling, leaf}})
	if err != nil {
		t.Fatal(err)
	}
	body, err := (&Engine{ModelID: "m"}).BuildRequest(messages)
	if err != nil {
		t.Fatal(err)
	}
	got := messageTexts(t, body)
	want := []string{"user:root question", "user:main question", "user:leaf question"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("active branch messages = %v, want %v", got, want)
	}
}

func TestReconstructRefusesExperimentalRolloverCompaction(t *testing.T) {
	task := userEntry("task", "", "authoritative task")
	kept := userEntry("kept", "task", "kept tail")
	compaction := scannedEntry("rollover", "kept", "compaction", map[string]any{
		"summary": "summary", "firstKeptEntryId": "kept", "tokensBefore": 100,
		"method": "soft", "details": map[string]string{"kind": "experimental-context-rollover"},
	})

	_, err := Reconstruct(&journal.ScanResult{Entries: []journal.Scanned{task, kept, compaction}})
	var unsupported *UnsupportedError
	if !errors.As(err, &unsupported) {
		t.Fatalf("rollover compaction error = %v, want UnsupportedError", err)
	}
	if unsupported.EntryID != "rollover" || unsupported.EntryType != "compaction" {
		t.Fatalf("unsupported = %+v, want the rollover compaction entry", unsupported)
	}
	if !strings.Contains(unsupported.Reason, "experimental context rollover") {
		t.Fatalf("unsupported reason = %q", unsupported.Reason)
	}
}

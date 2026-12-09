package projection

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// Each canary sits in a place a viewer without the journal grant must
// never be shown. Their presence in any output byte is a leak.
const (
	canaryThinking = "CANARY-THINKING-7f3a"
	canaryToolArg  = "CANARY-TOOLARG-9b21"
	canaryToolName = "canary_tool_55c0"
	canaryToolID   = "CANARY-CALLID-e1d4"
	canaryResult   = "CANARY-RESULT-42aa"
	canaryDialog   = "CANARY-DIALOG-0c9e"
	canaryEntryID  = "CANARY-ENTRY-6d17"
	canaryMember   = "CANARY-MEMBER-a8f2"
	canaryClientOp = "CANARY-CLIENTOP-3e55"
	canaryHash     = "CANARY-HASH-b104"
	canaryUnknown  = "CANARY-UNKNOWN-d9c3"
	canaryPartial  = "CANARY-PARTIAL-51be"
)

var canaries = []string{
	canaryThinking, canaryToolArg, canaryToolName, canaryToolID, canaryResult, canaryDialog,
	canaryEntryID, canaryMember, canaryClientOp, canaryHash, canaryUnknown, canaryPartial,
}

func assertNoCanary(t *testing.T, where string, frames [][]byte) {
	t.Helper()
	for _, f := range frames {
		for _, c := range canaries {
			if bytes.Contains(f, []byte(c)) {
				t.Errorf("%s leaked %s: %s", where, c, f)
			}
		}
	}
}

func update(kind string, fields string) []byte {
	// The partial message is what the verbatim event stream repeats on
	// every delta; it holds everything said and thought so far.
	return []byte(`{"type":"message_update","messageId":"m-` + canaryEntryID + `","message":{"role":"assistant","content":[{"type":"thinking","thinking":"` + canaryPartial + `"}]},"assistantMessageEvent":{"type":"` + kind + `"` + fields + `}}`)
}

// turn is one assistant message with thinking, text and a tool call,
// followed by the tool's execution, a dialog, and the end of the run.
func turn() [][]byte {
	return [][]byte{
		[]byte(`{"type":"agent_start"}`),
		[]byte(`{"type":"message_start","message":{"role":"assistant","content":[]}}`),
		update("start", ""),
		update("thinking_start", `,"contentIndex":0`),
		update("thinking_delta", `,"contentIndex":0,"delta":"`+canaryThinking+`"`),
		update("thinking_end", `,"contentIndex":0,"content":"`+canaryThinking+`"`),
		update("text_start", `,"contentIndex":1`),
		update("text_delta", `,"contentIndex":1,"delta":"Hello"`),
		update("text_delta", `,"contentIndex":1,"delta":", room."`),
		update("text_end", `,"contentIndex":1,"content":"Hello, room."`),
		update("toolcall_start", `,"contentIndex":2,"block":{"type":"toolCall","id":"`+canaryToolID+`","name":"`+canaryToolName+`"}`),
		update("toolcall_delta", `,"contentIndex":2,"delta":"{\"path\":\"`+canaryToolArg+`\"}"`),
		update("toolcall_end", `,"contentIndex":2,"toolCall":{"id":"`+canaryToolID+`","name":"`+canaryToolName+`","arguments":{"path":"`+canaryToolArg+`"}}`),
		update("text_start", `,"contentIndex":3`),
		update("text_delta", `,"contentIndex":3,"delta":"One moment."`),
		update("done", `,"reason":"toolUse","message":{"role":"assistant","content":[{"type":"thinking","thinking":"`+canaryThinking+`"}]}`),
		[]byte(`{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"` + canaryThinking + `"}]}}`),
		[]byte(`{"type":"tool_execution_start","toolCallId":"` + canaryToolID + `","toolName":"` + canaryToolName + `","args":{"path":"` + canaryToolArg + `"}}`),
		[]byte(`{"type":"tool_execution_update","toolCallId":"` + canaryToolID + `","partialResult":"` + canaryResult + `"}`),
		[]byte(`{"type":"extension_ui_request","id":"d1","method":"select","title":"` + canaryDialog + `","options":["` + canaryDialog + `"]}`),
		[]byte(`{"type":"tool_execution_end","toolCallId":"` + canaryToolID + `","result":{"content":[{"type":"text","text":"` + canaryResult + `"}]}}`),
		[]byte(`{"type":"journal_entry","entry":{"id":"` + canaryEntryID + `","type":"message"}}`),
		[]byte(`{"type":"some_future_frame","detail":"` + canaryUnknown + `"}`),
		[]byte(`{"type":"agent_end"}`),
	}
}

func run(t *testing.T, s *AgentStream, frames [][]byte) [][]byte {
	t.Helper()
	var out [][]byte
	for _, f := range frames {
		got, err := s.Project(f)
		if err != nil {
			t.Fatalf("Project(%s): %v", f, err)
		}
		out = append(out, got...)
	}
	return out
}

func previews(t *testing.T, frames [][]byte) []SpeechPreview {
	t.Helper()
	var out []SpeechPreview
	for _, f := range frames {
		var p SpeechPreview
		if err := json.Unmarshal(f, &p); err != nil {
			t.Fatalf("output %s: %v", f, err)
		}
		if p.Type == "speech_preview" {
			out = append(out, p)
		}
	}
	return out
}

func states(t *testing.T, frames [][]byte) []string {
	t.Helper()
	var out []string
	for _, f := range frames {
		var s CoarseState
		if err := json.Unmarshal(f, &s); err != nil {
			t.Fatalf("output %s: %v", f, err)
		}
		if s.Type == "agent_state" {
			out = append(out, s.State)
		}
	}
	return out
}

func TestJournalGrantPassesFramesUnchanged(t *testing.T) {
	s := NewAgentStream("a1", Grants{Journal: true})
	in := turn()
	out := run(t, s, in)
	if len(out) != len(in) {
		t.Fatalf("got %d frames, want %d", len(out), len(in))
	}
	for i := range in {
		if !bytes.Equal(out[i], in[i]) {
			t.Errorf("frame %d changed: %s", i, out[i])
		}
	}
}

func TestRoomOnlyViewerGetsStateAndNothingElse(t *testing.T) {
	out := run(t, NewAgentStream("a1", Grants{}), turn())
	assertNoCanary(t, "room-only stream", out)
	if got := previews(t, out); len(got) != 0 {
		t.Errorf("viewer without the preview grant received previews: %+v", got)
	}
	if got, want := strings.Join(states(t, out), ","), "running,waiting,idle"; got != want {
		t.Errorf("states = %s, want %s", got, want)
	}
	if len(out) != 3 {
		t.Errorf("got %d frames, want only the 3 state changes: %s", len(out), bytes.Join(out, []byte("\n")))
	}
}

func TestPreviewCarriesSpokenTextOnly(t *testing.T) {
	out := run(t, NewAgentStream("a1", Grants{Preview: true}), turn())
	assertNoCanary(t, "preview stream", out)

	text := map[int]string{}
	var ops []string
	for _, p := range previews(t, out) {
		if p.AgentID != "a1" || p.Preview != 1 {
			t.Errorf("preview frame %+v: want agent a1, preview 1", p)
		}
		ops = append(ops, p.Op)
		if p.Op == PreviewDelta {
			text[p.Block] += p.Text
		}
	}
	// Content indices 1 and 3 are text; 0 is thinking and 2 a tool call.
	// The viewer sees them as blocks 0 and 1, so it cannot count the others.
	if text[0] != "Hello, room." || text[1] != "One moment." || len(text) != 2 {
		t.Errorf("previewed text = %v, want blocks 0 and 1 only", text)
	}
	if got, want := strings.Join(ops, ","), "start,delta,delta,start,delta,end"; got != want {
		t.Errorf("preview ops = %s, want %s", got, want)
	}
}

func TestInterruptedReplyIsWithdrawn(t *testing.T) {
	for name, tail := range map[string][]byte{
		"stream error": update("error", `,"reason":"aborted","error":{"role":"assistant","content":[{"type":"thinking","thinking":"`+canaryThinking+`"}]}`),
		"run ended":    []byte(`{"type":"agent_end"}`),
		"new message":  update("start", ""),
	} {
		t.Run(name, func(t *testing.T) {
			s := NewAgentStream("a1", Grants{Preview: true})
			out := run(t, s, [][]byte{
				update("start", ""),
				update("text_start", `,"contentIndex":0`),
				update("text_delta", `,"contentIndex":0,"delta":"half a sen"`),
				tail,
			})
			assertNoCanary(t, name, out)
			got := previews(t, out)
			if len(got) == 0 || got[len(got)-1].Op != PreviewWithdrawn {
				t.Fatalf("last preview frame = %+v, want withdrawn", got)
			}
			for _, p := range got {
				if p.Op == PreviewEnd {
					t.Errorf("an interrupted reply was reported as ended: %+v", p)
				}
			}
		})
	}
}

func TestMessageWithoutTextSendsNoPreview(t *testing.T) {
	out := run(t, NewAgentStream("a1", Grants{Preview: true}), [][]byte{
		update("start", ""),
		update("thinking_delta", `,"contentIndex":0,"delta":"`+canaryThinking+`"`),
		update("toolcall_delta", `,"contentIndex":1,"delta":"`+canaryToolArg+`"`),
		update("done", `,"reason":"toolUse","message":{"role":"assistant","content":[]}`),
	})
	if len(out) != 0 {
		t.Errorf("a message with no spoken text produced frames: %s", bytes.Join(out, []byte("\n")))
	}
}

func TestLosingThePreviewMidMessageWithdrawsIt(t *testing.T) {
	s := NewAgentStream("a1", Grants{Preview: true})
	run(t, s, [][]byte{
		update("start", ""),
		update("text_delta", `,"contentIndex":0,"delta":"secret plan: "`),
	})
	revoked := s.SetGrants(Grants{})
	if got := previews(t, revoked); len(got) != 1 || got[0].Op != PreviewWithdrawn {
		t.Fatalf("revocation sent %+v, want one withdrawn frame", got)
	}
	after := run(t, s, [][]byte{
		update("text_delta", `,"contentIndex":0,"delta":"`+canaryUnknown+`"`),
		update("done", `,"reason":"stop","message":{"role":"assistant","content":[]}`),
	})
	if got := previews(t, after); len(got) != 0 {
		t.Errorf("frames after revocation: %+v", got)
	}
	assertNoCanary(t, "after revocation", after)
}

// A viewer granted the preview in the middle of a message has no start for
// what follows, so it waits for the next message.
func TestGainingThePreviewMidMessageStartsAtTheNextMessage(t *testing.T) {
	s := NewAgentStream("a1", Grants{})
	run(t, s, [][]byte{update("start", ""), update("text_delta", `,"contentIndex":0,"delta":"earlier "`)})
	if out := s.SetGrants(Grants{Preview: true}); len(out) != 0 {
		t.Fatalf("grant produced frames: %s", bytes.Join(out, []byte("\n")))
	}
	rest := run(t, s, [][]byte{
		update("text_delta", `,"contentIndex":0,"delta":"tail of the old message"`),
		update("done", `,"reason":"stop","message":{"role":"assistant","content":[]}`),
	})
	if got := previews(t, rest); len(got) != 0 {
		t.Errorf("tail of a message the viewer never saw start: %+v", got)
	}
	next := previews(t, run(t, s, [][]byte{update("start", ""), update("text_delta", `,"contentIndex":0,"delta":"fresh"`)}))
	if len(next) != 2 || next[0].Op != PreviewStart || next[1].Text != "fresh" {
		t.Errorf("next message previews = %+v, want start then delta", next)
	}
}

func TestSnapshotThenLiveDeltasContinueTheSameBlocks(t *testing.T) {
	s := NewAgentStream("a1", Grants{Preview: true})
	snap := previews(t, s.Snapshot([]TextBlock{{Index: 1, Text: "Hello"}, {Index: 3, Text: ""}}))
	live := previews(t, run(t, s, [][]byte{
		update("text_delta", `,"contentIndex":1,"delta":", room."`),
		update("text_delta", `,"contentIndex":3,"delta":"More."`),
		update("done", `,"reason":"stop","message":{"role":"assistant","content":[]}`),
	}))
	text := map[int]string{}
	starts := 0
	for _, p := range append(snap, live...) {
		switch p.Op {
		case PreviewStart:
			starts++
		case PreviewDelta:
			text[p.Block] += p.Text
		}
	}
	if starts != 2 {
		t.Errorf("%d block starts, want 2 (no block started twice)", starts)
	}
	if text[0] != "Hello, room." || text[1] != "More." {
		t.Errorf("text after snapshot = %v", text)
	}
	if none := NewAgentStream("a1", Grants{}).Snapshot([]TextBlock{{Index: 0, Text: "x"}}); len(none) != 0 {
		t.Errorf("snapshot without the preview grant: %s", bytes.Join(none, []byte("\n")))
	}
}

func TestRoomEventKeepsOnlyPublicFields(t *testing.T) {
	rows := map[string]string{
		"speech": `{"seq":7,"kind":"speech","agentId":"a1","entryId":"` + canaryEntryID + `","originSeq":5,"membershipId":"` + canaryMember + `","recovered":true,"timestamp":"t","payload":{"text":"said aloud","thinking":"` + canaryThinking + `"},"futureField":"` + canaryUnknown + `"}`,
		"post":   `{"seq":5,"kind":"post","principal":"operator","clientOpId":"` + canaryClientOp + `","payloadHash":"` + canaryHash + `","timestamp":"t","payload":{"text":"a question"}}`,
		"member": `{"seq":1,"kind":"membership","agentId":"a1","membershipId":"` + canaryMember + `","timestamp":"t","payload":{"action":"joined"}}`,
		"future": `{"seq":9,"kind":"future_kind","timestamp":"t","payload":{"text":"` + canaryUnknown + `"}}`,
	}
	for name, row := range rows {
		out, err := RoomEvent([]byte(row), Grants{Preview: true})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		assertNoCanary(t, "room "+name, [][]byte{out})
	}

	out, _ := RoomEvent([]byte(rows["speech"]), Grants{})
	var got PublicRoomEvent
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	want := PublicRoomEvent{Seq: 7, Kind: "speech", AgentID: "a1", OriginSeq: 5, Recovered: true, Timestamp: "t", Text: "said aloud"}
	if got != want {
		t.Errorf("speech row = %+v, want %+v", got, want)
	}

	full, err := RoomEvent([]byte(rows["speech"]), Grants{Journal: true})
	if err != nil || string(full) != rows["speech"] {
		t.Errorf("journal grant changed the row: %s (%v)", full, err)
	}
}

func TestUnreadableInputSendsNothingAndQuotesNothing(t *testing.T) {
	bad := []byte(`{"type":"message_update","assistantMessageEvent":{"delta":"` + canaryThinking)
	out, err := NewAgentStream("a1", Grants{Preview: true}).Project(bad)
	if !errors.Is(err, ErrUnreadable) || len(out) != 0 {
		t.Fatalf("Project(bad) = %s, %v", bytes.Join(out, nil), err)
	}
	row, err := RoomEvent(bad, Grants{})
	if !errors.Is(err, ErrUnreadable) || row != nil {
		t.Fatalf("RoomEvent(bad) = %s, %v", row, err)
	}
	if strings.Contains(err.Error(), canaryThinking) {
		t.Errorf("error text quotes the payload: %v", err)
	}
}

// A viewer that attaches in the middle of a message is given the text so
// far and then continues with the live deltas, as one preview.
func TestInFlightSnapshotJoinsTheLiveStream(t *testing.T) {
	frames := turn()
	var inflight InFlight
	cut := -1
	for i, f := range frames {
		inflight.Observe(f)
		if !inflight.Running() {
			t.Fatalf("frame %d: the run is open but Running() is false", i)
		}
		if len(inflight.Blocks()) > 0 && inflight.Blocks()[0].Text != "" {
			cut = i
			break
		}
	}
	if cut < 0 {
		t.Fatal("the fixture turn never streamed text")
	}
	late := NewAgentStream("a1", Grants{Preview: true})
	got := late.Snapshot(inflight.Blocks())
	whole := NewAgentStream("a1", Grants{Preview: true})
	var want [][]byte
	for i, f := range frames {
		out, err := whole.Project(f)
		if err != nil {
			t.Fatal(err)
		}
		if i > cut {
			more, err := late.Project(f)
			if err != nil {
				t.Fatal(err)
			}
			got = append(got, more...)
		}
		want = append(want, out...)
	}
	text := func(frames [][]byte) string {
		var s strings.Builder
		for _, f := range frames {
			var p SpeechPreview
			if json.Unmarshal(f, &p) == nil && p.Type == "speech_preview" {
				s.WriteString(p.Op + ":" + p.Text + "|")
			}
		}
		return strings.ReplaceAll(s.String(), "start:|", "")
	}
	join := func(frames [][]byte) string {
		var s strings.Builder
		for _, f := range frames {
			var p SpeechPreview
			if json.Unmarshal(f, &p) == nil && p.Type == "speech_preview" && p.Op == PreviewDelta {
				s.WriteString(p.Text)
			}
		}
		return s.String()
	}
	if join(got) != join(want) || join(want) == "" {
		t.Errorf("late viewer text = %q, whole stream text = %q", join(got), join(want))
	}
	if !strings.HasSuffix(text(got), "end:|") && !strings.Contains(text(got), "withdrawn:|") {
		t.Errorf("late viewer's preview never closed: %s", text(got))
	}
	inflight = InFlight{}
	for _, f := range frames {
		inflight.Observe(f)
	}
	if n := len(inflight.Blocks()); n != 0 || inflight.Running() {
		t.Errorf("after the run ended: %d block(s) in flight, running=%v", n, inflight.Running())
	}
}

package modelport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"testing"
)

func drain(t *testing.T, s Stream) []Event {
	t.Helper()
	var out []Event
	for {
		ev, err := s.Next()
		if errors.Is(err, io.EOF) {
			return out
		}
		if err != nil {
			t.Fatalf("Next: %v", err)
		}
		out = append(out, ev)
	}
}

// What an engine journals is done.Message; what a viewer saw is the
// deltas. The two must describe the same text.
func TestTextReplyDeltasAddUpToTheFinalMessage(t *testing.T) {
	port := &Scripted{Replies: [][]Event{TextReply("Hello <there> & 路径", "second")}}
	stream, err := port.Stream(context.Background(), []byte(`{"modelId":"m"}`))
	if err != nil {
		t.Fatal(err)
	}
	events := drain(t, stream)
	text := map[int]string{}
	for _, ev := range events {
		if ev.Type == EventTextDelta {
			text[ev.ContentIndex] += ev.Delta
		}
	}
	last := events[len(events)-1]
	if last.Type != EventDone {
		t.Fatalf("last event = %q, want done", last.Type)
	}
	var message struct {
		Role    string `json:"role"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		StopReason string `json:"stopReason"`
	}
	if err := json.Unmarshal(last.Message, &message); err != nil {
		t.Fatal(err)
	}
	if message.Role != "assistant" || message.StopReason != "stop" || len(message.Content) != 2 {
		t.Fatalf("final message = %s", last.Message)
	}
	for i, block := range message.Content {
		if text[i] != block.Text {
			t.Errorf("block %d: deltas gave %q, message holds %q", i, text[i], block.Text)
		}
	}
	if got := port.Requests(); len(got) != 1 || string(got[0]) != `{"modelId":"m"}` {
		t.Errorf("recorded requests = %q", got)
	}
}

func TestCancelMidReplyStopsTheStream(t *testing.T) {
	gate := make(chan struct{}, 1)
	port := &Scripted{Replies: [][]Event{TextReply("never finished")}, Gate: gate}
	ctx, cancel := context.WithCancel(context.Background())
	stream, err := port.Stream(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	gate <- struct{}{}
	if ev, err := stream.Next(); err != nil || ev.Type != EventStart {
		t.Fatalf("first event = %+v, %v", ev, err)
	}
	cancel()
	if _, err := stream.Next(); !errors.Is(err, context.Canceled) {
		t.Fatalf("Next after cancel = %v, want context.Canceled", err)
	}
}

// A reply that stops without a terminal event is a broken transport, not
// the end of a message: an engine must not journal what it has so far.
func TestReplyWithoutTerminalEventIsAnError(t *testing.T) {
	port := &Scripted{Replies: [][]Event{{{Type: EventStart}, {Type: EventTextDelta, Delta: "half"}}}}
	stream, err := port.Stream(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := stream.Next(); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := stream.Next(); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("Next past a truncated reply = %v, want io.ErrUnexpectedEOF", err)
	}
}

func TestMoreRequestsThanRepliesIsRefusedAndRecorded(t *testing.T) {
	port := &Scripted{}
	if _, err := port.Stream(context.Background(), []byte("{}")); !errors.Is(err, ErrScriptExhausted) {
		t.Fatalf("Stream = %v, want ErrScriptExhausted", err)
	}
	if len(port.Requests()) != 1 {
		t.Error("the unanswered request was not recorded")
	}
}

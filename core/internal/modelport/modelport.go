// Package modelport is the daemon's port to a model.
//
// An engine hands the port one request body and pulls the reply as a
// sequence of events. The body is the JSON the pi-native route accepts
// (POST /v1/pi/stream: {modelId, context, options}); the port does not
// interpret it. Events follow the slim pi-native wire, which is
// ProxyAssistantMessageEvent in packages/agent/src/proxy.ts: deltas carry
// an index and the new text only, and the whole assistant message arrives
// once, in the terminal event.
//
// The stream is pulled, not pushed: nothing is read from the model service
// until the engine asks for the next event, so a slow engine holds the
// producer back instead of filling memory.
package modelport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
)

// Event types.
const (
	EventStart         = "start"
	EventTextStart     = "text_start"
	EventTextDelta     = "text_delta"
	EventTextEnd       = "text_end"
	EventThinkingStart = "thinking_start"
	EventThinkingDelta = "thinking_delta"
	EventThinkingEnd   = "thinking_end"
	EventImageEnd      = "image_end"
	EventToolCallStart = "toolcall_start"
	EventToolCallDelta = "toolcall_delta"
	EventToolCallEnd   = "toolcall_end"
	EventDone          = "done"
	EventError         = "error"
)

// Error classes carried by a terminal error event. The model service
// classifies; engines never parse error text.
const (
	ClassRetryable       = "retryable"
	ClassUsageLimit      = "usage_limit"
	ClassContextOverflow = "context_overflow"
	ClassAborted         = "aborted"
	// ClassConsumerStalled: the reader stopped pulling and the service cut
	// the stream. The one class a step may be retried for once.
	ClassConsumerStalled = "consumer_stalled"
	// ClassReplyTooLarge and ClassBlobStoreFailed: the provider completed a
	// reply that could not be delivered. Never retried; usage is still owed.
	ClassReplyTooLarge   = "reply_too_large"
	ClassBlobStoreFailed = "blob_store_failed"
	ClassFatal           = "fatal"
)

// Event is one step of a model reply.
type Event struct {
	Type string
	// ContentIndex is the block's position in the message's content, for
	// every block event.
	ContentIndex int
	// Delta is the text added by a text, thinking or tool-call delta. For a
	// tool call it is raw argument text, not necessarily valid JSON yet.
	Delta string
	// ToolCallID and ToolName are set on toolcall_start.
	ToolCallID string
	ToolName   string
	// Arguments is the provider's latest parse of a tool call's arguments,
	// present on a toolcall_delta only when that parse changed.
	Arguments json.RawMessage
	// Reason is the stop reason of a terminal event.
	Reason string
	// Message is the whole assistant message of a done event, exactly as
	// the provider adapter produced it. It is what an engine journals.
	Message json.RawMessage
	// Failure is set on an error event.
	Failure *Failure
}

// Failure describes a reply that did not complete.
type Failure struct {
	Class        string
	Text         string
	RetryAfterMs int64
	// Usage is the provider's usage for the failed attempt when known. It
	// is journaled even though the reply is discarded.
	Usage json.RawMessage
}

// Terminal reports whether the event ends its stream.
func (e Event) Terminal() bool { return e.Type == EventDone || e.Type == EventError }

// Port starts model requests.
type Port interface {
	// Stream sends one request. The context bounds the whole reply:
	// cancelling it aborts the provider request.
	Stream(ctx context.Context, body []byte) (Stream, error)
}

// Stream is one reply being pulled.
type Stream interface {
	// Next returns the next event. After a terminal event it returns
	// io.EOF. Any other error means the stream broke before its terminal
	// event: the step was not completed and nothing from it may be journaled.
	Next() (Event, error)
	// Close releases the stream. Closing before the terminal event aborts
	// the request.
	Close() error
}

// ErrScriptExhausted is returned by Scripted when asked for more replies
// than it was given.
var ErrScriptExhausted = errors.New("modelport: scripted port has no reply left")

// Scripted is a Port for tests. Each Stream call consumes the next reply
// and records the request body it was given.
type Scripted struct {
	// Replies are returned in order, one per Stream call.
	Replies [][]Event
	// Gate, when set, makes every Next wait for one value, so a test can
	// step a reply and cancel it at a chosen point.
	Gate chan struct{}

	mu       sync.Mutex
	requests [][]byte
	next     int
}

// Requests returns the bodies received so far, in order.
func (s *Scripted) Requests() [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([][]byte(nil), s.requests...)
}

// Stream implements Port.
func (s *Scripted) Stream(ctx context.Context, body []byte) (Stream, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, append([]byte(nil), body...))
	if s.next >= len(s.Replies) {
		return nil, ErrScriptExhausted
	}
	events := s.Replies[s.next]
	s.next++
	return &scriptedStream{ctx: ctx, events: events, gate: s.Gate}, nil
}

type scriptedStream struct {
	ctx    context.Context
	events []Event
	gate   chan struct{}
	pos    int
	ended  bool
	closed bool
}

func (s *scriptedStream) Next() (Event, error) {
	if s.closed {
		return Event{}, errors.New("modelport: stream is closed")
	}
	if s.ended {
		return Event{}, io.EOF
	}
	if s.gate != nil {
		select {
		case <-s.gate:
		case <-s.ctx.Done():
			return Event{}, s.ctx.Err()
		}
	} else if err := s.ctx.Err(); err != nil {
		return Event{}, err
	}
	if s.pos >= len(s.events) {
		// The script stopped short of a terminal event: a broken transport.
		return Event{}, io.ErrUnexpectedEOF
	}
	ev := s.events[s.pos]
	s.pos++
	if ev.Terminal() {
		s.ended = true
	}
	return ev, nil
}

func (s *scriptedStream) Close() error {
	s.closed = true
	return nil
}

// TextReply builds the events of a reply made of text blocks, ending in a
// done event whose message has every field a NeoPi assistant message has.
// Each block is delivered as two deltas so consumers must accumulate.
func TextReply(blocks ...string) []Event {
	type textBlock struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	type cost struct {
		Input      int `json:"input"`
		Output     int `json:"output"`
		CacheRead  int `json:"cacheRead"`
		CacheWrite int `json:"cacheWrite"`
		Total      int `json:"total"`
	}
	type usage struct {
		Input       int  `json:"input"`
		Output      int  `json:"output"`
		CacheRead   int  `json:"cacheRead"`
		CacheWrite  int  `json:"cacheWrite"`
		TotalTokens int  `json:"totalTokens"`
		Cost        cost `json:"cost"`
	}
	message := struct {
		Role       string      `json:"role"`
		Content    []textBlock `json:"content"`
		API        string      `json:"api"`
		Provider   string      `json:"provider"`
		Model      string      `json:"model"`
		Usage      usage       `json:"usage"`
		StopReason string      `json:"stopReason"`
		Timestamp  int64       `json:"timestamp"`
	}{Role: "assistant", Content: []textBlock{}, API: "scripted", Provider: "scripted", Model: "scripted", StopReason: "stop"}

	events := []Event{{Type: EventStart}}
	for i, text := range blocks {
		message.Content = append(message.Content, textBlock{Type: "text", Text: text})
		half := len(text) / 2
		for half > 0 && half < len(text) && text[half]&0xC0 == 0x80 {
			half-- // never split inside a UTF-8 sequence
		}
		events = append(events, Event{Type: EventTextStart, ContentIndex: i})
		for _, part := range []string{text[:half], text[half:]} {
			if part != "" {
				events = append(events, Event{Type: EventTextDelta, ContentIndex: i, Delta: part})
			}
		}
		events = append(events, Event{Type: EventTextEnd, ContentIndex: i})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(message); err != nil {
		panic(err) // a struct of strings and integers always encodes
	}
	return append(events, Event{Type: EventDone, Reason: "stop", Message: bytes.TrimSuffix(buf.Bytes(), []byte("\n"))})
}

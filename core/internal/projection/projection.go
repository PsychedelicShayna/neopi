// Package projection decides what one viewer may receive.
//
// A viewer that holds the journal grant for an agent receives that agent's
// frames and room rows unchanged. Every other viewer receives only what
// this package builds for it: room rows reduced to their public fields,
// and, when it holds the preview grant, the provisional text of an
// assistant message while it streams.
//
// Nothing is filtered out of a private frame. Output for a viewer without
// the journal grant is constructed from named fields, so a field added to a
// native frame or a room row later cannot reach such a viewer by default.
package projection

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// Grants are one viewer's rights over one agent in one room.
type Grants struct {
	// Journal: the agent's private journal and live frames (thinking, tool
	// calls and results, dialogs, entry ids).
	Journal bool
	// Preview: the provisional text of an assistant message as it streams.
	// Without it the viewer sees speech only once it is committed to the room.
	Preview bool
}

// ErrUnreadable reports a frame or row that could not be parsed. Nothing
// was produced for it. The error never carries any part of the payload.
var ErrUnreadable = errors.New("projection: unreadable input; nothing sent")

func marshal(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		// Only this package's own structs of strings and integers reach here.
		panic(fmt.Sprintf("projection: encode %T: %v", v, err))
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

// PublicRoomEvent is a room log row as a viewer without the journal grant
// receives it. It has no journal entry id, membership id, client operation
// id or payload hash: those identify private records or another
// principal's request.
type PublicRoomEvent struct {
	Seq       int64  `json:"seq"`
	Kind      string `json:"kind"`
	AgentID   string `json:"agentId,omitempty"`
	Principal string `json:"principal,omitempty"`
	OriginSeq int64  `json:"originSeq,omitempty"`
	Recovered bool   `json:"recovered,omitempty"`
	Timestamp string `json:"timestamp"`
	Text      string `json:"text,omitempty"`
	Action    string `json:"action,omitempty"`
}

// RoomEvent projects one room log row.
func RoomEvent(row []byte, g Grants) ([]byte, error) {
	if g.Journal {
		return row, nil
	}
	var in struct {
		Seq       int64  `json:"seq"`
		Kind      string `json:"kind"`
		AgentID   string `json:"agentId"`
		Principal string `json:"principal"`
		OriginSeq int64  `json:"originSeq"`
		Recovered bool   `json:"recovered"`
		Timestamp string `json:"timestamp"`
		Payload   struct {
			Text   string `json:"text"`
			Action string `json:"action"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(row, &in); err != nil {
		return nil, ErrUnreadable
	}
	out := PublicRoomEvent{
		Seq: in.Seq, Kind: in.Kind, AgentID: in.AgentID, Principal: in.Principal,
		OriginSeq: in.OriginSeq, Recovered: in.Recovered, Timestamp: in.Timestamp,
	}
	switch in.Kind {
	case "post", "speech", "notice":
		out.Text = in.Payload.Text
	case "membership":
		out.Action = in.Payload.Action
	default:
		// An unknown kind is announced without content.
	}
	return marshal(out), nil
}

// Preview operations.
const (
	PreviewStart     = "start"
	PreviewDelta     = "delta"
	PreviewEnd       = "end"
	PreviewWithdrawn = "withdrawn"
)

// SpeechPreview is the provisional text of one assistant message. It is
// never durable: a preview that ends is replaced by the committed room row,
// and one that is withdrawn was never said.
type SpeechPreview struct {
	Type    string `json:"type"` // "speech_preview"
	AgentID string `json:"agentId"`
	// Preview numbers the previewed messages of this subscription. It is
	// not a journal or message id.
	Preview int    `json:"preview"`
	Op      string `json:"op"`
	// Block numbers the text blocks of the message from 0. Thinking and
	// tool-call blocks are not counted, so their number stays private.
	Block int    `json:"block"`
	Text  string `json:"text,omitempty"`
}

// CoarseState is the only thing a viewer without the journal grant learns
// about an agent's activity.
type CoarseState struct {
	Type    string `json:"type"` // "agent_state"
	AgentID string `json:"agentId"`
	State   string `json:"state"` // "running", "waiting" or "idle"
}

// TextBlock is one text block of a message in flight, for a viewer that
// attaches while the message streams. Index is the block's position in the
// message's content.
type TextBlock struct {
	Index int
	Text  string
}

// AgentStream projects one agent's live frames for one viewer. It is not
// safe for concurrent use: the viewer's single writer owns it.
type AgentStream struct {
	agentID string
	grants  Grants

	previews int         // previews started so far
	open     bool        // a preview has been started and not closed
	blocks   map[int]int // content index of a text block -> its number among text blocks
	// skipMessage drops text until the next message starts. Set when the
	// viewer gains or regains the preview in the middle of a message: it
	// has no start for the text that would follow.
	skipMessage bool
	state       string
}

// NewAgentStream starts a projection for one viewer of one agent.
func NewAgentStream(agentID string, g Grants) *AgentStream {
	return &AgentStream{agentID: agentID, grants: g, blocks: map[int]int{}}
}

// SetGrants applies a grant change at the viewer's writer barrier and
// returns what must be sent because of it. A viewer that loses the preview
// in the middle of a message is told the preview is withdrawn.
func (s *AgentStream) SetGrants(g Grants) [][]byte {
	var out [][]byte
	hadPreview := !s.grants.Journal && s.grants.Preview
	hasPreview := !g.Journal && g.Preview
	if hadPreview && !hasPreview {
		out = s.closePreview(PreviewWithdrawn)
	}
	if hasPreview && !hadPreview {
		s.skipMessage = true
	}
	s.grants = g
	return out
}

// Snapshot gives a viewer that attaches in the middle of a message the text
// streamed so far. Viewers with the journal grant get their snapshot from
// the journal stream instead, and viewers without the preview get nothing.
func (s *AgentStream) Snapshot(blocks []TextBlock) [][]byte {
	if s.grants.Journal || !s.grants.Preview {
		return nil
	}
	s.resetMessage()
	var out [][]byte
	for _, b := range blocks {
		out = append(out, s.text(b.Index, PreviewStart, "")...)
		if b.Text != "" {
			out = append(out, s.text(b.Index, PreviewDelta, b.Text)...)
		}
	}
	return out
}

// Project returns the frames to send this viewer for one native agent
// frame, in order. It returns none when the viewer may not see the frame.
func (s *AgentStream) Project(frame []byte) ([][]byte, error) {
	if s.grants.Journal {
		return [][]byte{frame}, nil
	}
	var in struct {
		Type    string `json:"type"`
		Message struct {
			Role string `json:"role"`
		} `json:"message"`
		Event struct {
			Type         string `json:"type"`
			ContentIndex *int   `json:"contentIndex"`
			Delta        string `json:"delta"`
		} `json:"assistantMessageEvent"`
	}
	if err := json.Unmarshal(frame, &in); err != nil {
		return nil, ErrUnreadable
	}
	switch in.Type {
	case "agent_start":
		return s.setState("running"), nil
	case "agent_end":
		// A run that ends with a preview still open did not complete that
		// message.
		return append(s.closePreview(PreviewWithdrawn), s.setState("idle")...), nil
	case "extension_ui_request", "tool_approval_request", "plan_proposal_request":
		// The viewer learns that the agent waits, never what it asks.
		return s.setState("waiting"), nil
	case "message_update":
		if in.Message.Role != "assistant" || !s.grants.Preview {
			return nil, nil
		}
		return s.assistantEvent(in.Event.Type, in.Event.ContentIndex, in.Event.Delta), nil
	default:
		return nil, nil
	}
}

func (s *AgentStream) assistantEvent(kind string, index *int, delta string) [][]byte {
	switch kind {
	case "start":
		// A new message. One left open was never completed.
		out := s.closePreview(PreviewWithdrawn)
		s.resetMessage()
		return out
	case "done":
		out := s.closePreview(PreviewEnd)
		s.resetMessage()
		return out
	case "error":
		out := s.closePreview(PreviewWithdrawn)
		s.resetMessage()
		return out
	}
	if s.skipMessage || index == nil {
		return nil
	}
	switch kind {
	case "text_start":
		return s.text(*index, PreviewStart, "")
	case "text_delta":
		if delta == "" {
			return nil
		}
		if _, known := s.blocks[*index]; !known {
			// No start was seen for this block (the producer coalesced it
			// away, or the viewer joined late): open it first.
			return append(s.text(*index, PreviewStart, ""), s.text(*index, PreviewDelta, delta)...)
		}
		return s.text(*index, PreviewDelta, delta)
	default:
		// Thinking, tool calls, images and block ends are not previewed.
		return nil
	}
}

func (s *AgentStream) resetMessage() {
	s.blocks = map[int]int{}
	s.skipMessage = false
}

func (s *AgentStream) text(index int, op, text string) [][]byte {
	block, known := s.blocks[index]
	if !known {
		block = len(s.blocks)
		s.blocks[index] = block
	} else if op == PreviewStart {
		return nil
	}
	if !s.open {
		s.open = true
		s.previews++
	}
	return [][]byte{marshal(SpeechPreview{
		Type: "speech_preview", AgentID: s.agentID, Preview: s.previews, Op: op, Block: block, Text: text,
	})}
}

func (s *AgentStream) closePreview(op string) [][]byte {
	if !s.open {
		return nil
	}
	s.open = false
	return [][]byte{marshal(SpeechPreview{Type: "speech_preview", AgentID: s.agentID, Preview: s.previews, Op: op})}
}

func (s *AgentStream) setState(state string) [][]byte {
	if s.state == state {
		return nil
	}
	s.state = state
	return [][]byte{marshal(CoarseState{Type: "agent_state", AgentID: s.agentID, State: state})}
}

// InFlight keeps the text of the assistant message an agent is streaming,
// so a viewer that attaches in the middle of it can be given a Snapshot.
// The agent's single producer owns it.
type InFlight struct {
	running bool
	blocks  []TextBlock
	at      map[int]int // content index -> position in blocks
}

// Observe records one native agent frame, in production order.
func (f *InFlight) Observe(frame []byte) {
	var in struct {
		Type    string `json:"type"`
		Message struct {
			Role string `json:"role"`
		} `json:"message"`
		Event struct {
			Type         string `json:"type"`
			ContentIndex *int   `json:"contentIndex"`
			Delta        string `json:"delta"`
		} `json:"assistantMessageEvent"`
	}
	if err := json.Unmarshal(frame, &in); err != nil {
		return
	}
	switch in.Type {
	case "agent_start":
		f.running = true
	case "agent_end":
		f.running = false
		f.blocks, f.at = nil, nil
	case "message_update":
		if in.Message.Role != "assistant" {
			return
		}
		switch in.Event.Type {
		case "start", "done", "error":
			f.blocks, f.at = nil, nil
		case "text_start", "text_delta":
			if in.Event.ContentIndex == nil {
				return
			}
			pos, known := f.at[*in.Event.ContentIndex]
			if !known {
				if f.at == nil {
					f.at = map[int]int{}
				}
				pos = len(f.blocks)
				f.at[*in.Event.ContentIndex] = pos
				f.blocks = append(f.blocks, TextBlock{Index: *in.Event.ContentIndex})
			}
			f.blocks[pos].Text += in.Event.Delta
		}
	}
}

// Blocks returns a copy of the text streamed so far in the open message.
func (f *InFlight) Blocks() []TextBlock {
	return append([]TextBlock(nil), f.blocks...)
}

// Running reports whether a run is open: a start was observed and no end.
func (f *InFlight) Running() bool { return f.running }

// State tells a viewer that attaches what the agent is doing at that
// moment. Viewers with the journal grant read it from the frames they get.
func (s *AgentStream) State(state string) [][]byte {
	if s.grants.Journal {
		return nil
	}
	return s.setState(state)
}

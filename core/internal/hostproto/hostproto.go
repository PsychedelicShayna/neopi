// Package hostproto defines the host-to-Go protocol between an engine host
// (package 4, Ashgrove) and neocored (package 1, Orrin). This file is the
// single definition; package 4 stubs against it and package 1 adopts the
// same shapes when the actor lands. Changing a shape here is a protocol
// change: bump Version and tell the council group.
//
// Transport: LF-delimited JSON over the host's private Unix socket to
// neocored. Every request carries an ID and its reply echoes it in Re, so
// concurrent requests for different agents on one socket can be told apart.
// Every operation from a host carries that host's per-agent Epoch;
// operations from a stale epoch are rejected unwritten (fencing between the
// host as writer-through-storage and Go writing directly while no session
// is live).
package hostproto

import "encoding/json"

// Version is the host protocol version, checked at the host handshake
// alongside the wire-schema hash and build stamp.
const Version = 1

// Hello is the host's first frame.
type Hello struct {
	Kind            string `json:"kind"` // "hello"
	ID              string `json:"id"`
	ProtocolVersion int    `json:"protocolVersion"`
	BuildVersion    string `json:"buildVersion"`
	SchemaHash      string `json:"schemaHash"`
	FormatVersion   int    `json:"formatVersion"` // session format the host writes
	HostID          string `json:"hostId"`
}

// Welcome is Go's reply to Hello.
type Welcome struct {
	Kind   string `json:"kind"` // "welcome"
	Re     string `json:"re"`
	Daemon string `json:"daemon"`
}

// SessionOpen asks the host to create (or recreate) the session for one
// agent from its journal. CommittedLength and LeafID bound what the host
// may read: bytes past CommittedLength do not exist as far as the host is
// concerned. Epoch fences every later operation for this agent from this
// host incarnation.
type SessionOpen struct {
	Kind            string `json:"kind"` // "session_open"
	ID              string `json:"id"`
	AgentID         string `json:"agentId"`
	Epoch           uint64 `json:"epoch"`
	JournalPath     string `json:"journalPath"`
	CommittedLength int64  `json:"committedLength"`
	LeafID          string `json:"leafId"`
	Title           string `json:"title"`
	Cwd             string `json:"cwd"`
	// Engine is "hosted" for Track H sessions opened through this protocol.
	Engine string `json:"engine"`
}

// SessionOpenReply reports the opened session's state.
type SessionOpenReply struct {
	Kind    string `json:"kind"` // "session_open_reply"
	Re      string `json:"re"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	// LeafID as the host derived it from the journal; Go requires it to
	// equal the leaf it announced, else the host is replaced.
	LeafID string `json:"leafId"`
	Error  string `json:"error,omitempty"`
}

// SessionClose disposes one session in the host (park or host drain). The
// host must not emit further storage operations for the agent after acking.
type SessionClose struct {
	Kind    string `json:"kind"` // "session_close"
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	// Reason is "park", "drain", "replace", or "shutdown".
	Reason string `json:"reason"`
}

// MarkerRequest asks the host to append one Go marker entry through the
// session's own SessionManager (the single-writer rule while a session is
// live: Go's markers — neocore.turn, neocore.publish intent is Go-written
// only when no session is live; see daemon docs — go through the session so
// its size bookkeeping stays correct). The host ack arrives as the entry's
// StorageAck via the normal storage path; this frame only carries intent.
type MarkerRequest struct {
	Kind    string `json:"kind"` // "marker_request"
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	// CustomType is e.g. "neocore.turn", "neocore.membership".
	CustomType string `json:"customType"`
	// Data is the marker payload as JSON text (byte-exact, as Go composed it
	// from structured fields — Go composes no prompt text, markers are data).
	Data string `json:"data"`
}

// StorageOp is one journal storage operation forwarded by
// DaemonSessionStorage. Go replies StorageAck after the operation is
// durable (written and fsynced per the journal's sync class); the host's
// confirmWrites waits on that ack.
type StorageOp struct {
	Kind    string `json:"kind"` // "storage_op"
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	// Op is one of: append, rewrite (whole-file atomic replace),
	// title (title-slot update).
	Op string `json:"op"`
	// Lines holds complete JSONL lines as strings (no trailing newlines)
	// for append; for rewrite it holds the full replacement body in order.
	// Strings, not []byte: on the wire they are byte-exact UTF-8 JSON text,
	// not base64.
	Lines []string `json:"lines,omitempty"`
	// ExpectedSize is the host's expected current journal size for rewrite
	// (compare-and-swap against Go's accepted length); -1 when unused.
	ExpectedSize int64  `json:"expectedSize"`
	Title        string `json:"title,omitempty"`
	TitleSource  string `json:"titleSource,omitempty"`
	UpdatedAt    string `json:"updatedAt,omitempty"`
}

// StorageAck confirms a StorageOp is durable, or refuses it.
type StorageAck struct {
	Kind            string `json:"kind"` // "storage_ack"
	Re              string `json:"re"`
	OK              bool   `json:"ok"`
	CommittedLength int64  `json:"committedLength"` // journal bytes Go has accepted
	LeafID          string `json:"leafId"`
	Error           string `json:"error,omitempty"`
}

// ToolGate asks Go to admit one tool execution. Go checks grants and epoch,
// durably records the allow (registry) and the tool-start entry's fsync,
// and only then replies ToolGateReply with Allowed. The wrapper must not
// enter execute before that reply.
type ToolGate struct {
	Kind    string `json:"kind"` // "tool_gate"
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	TurnID  string `json:"turnId"`
	// EntryID is the assistant entry carrying the call. Providers may reuse
	// tool call ids across turns, so the pair (EntryID, ToolCallID) is the
	// identity; ToolCallID alone is not.
	EntryID    string `json:"entryId"`
	ToolCallID string `json:"toolCallId"`
	ToolName   string `json:"toolName"`
}

// ToolGateReply answers a ToolGate.
type ToolGateReply struct {
	Kind       string `json:"kind"` // "tool_gate_reply"
	Re         string `json:"re"`
	EntryID    string `json:"entryId"`
	ToolCallID string `json:"toolCallId"`
	// Decision is "allowed", "denied" (grant), or "stale_epoch".
	Decision string `json:"decision"`
	// Ticket is a one-use token recorded by Go with the allow.
	Ticket string `json:"ticket,omitempty"`
}

// RunLicence asks Go to license a self-started run (IRC wake, auto-continue,
// scheduled continuation) before its first model request.
type RunLicence struct {
	Kind    string `json:"kind"` // "run_licence"
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	// Origin names the self-start source ("irc_wake", "auto_continue",
	// "scheduled", "mailbox").
	Origin string `json:"origin"`
}

// RequestLicence asks Go for a provider slot for one logical model request
// (not per HTTP attempt: SDK-internal retries ride the same licence) and
// doubles as the drain barrier — once draining, new licences are refused.
// The slot is keyed by provider plus account identity (never a token).
type RequestLicence struct {
	Kind      string `json:"kind"` // "request_licence"
	ID        string `json:"id"`
	AgentID   string `json:"agentId"`
	Epoch     uint64 `json:"epoch"`
	Provider  string `json:"provider"`
	Account   string `json:"account"`
	RequestID string `json:"requestId"`
}

// LicenceReply answers RunLicence and RequestLicence.
type LicenceReply struct {
	Kind      string `json:"kind"` // "licence_reply"
	Re        string `json:"re"`
	RequestID string `json:"requestId,omitempty"`
	Allowed   bool   `json:"allowed"`
	Reason    string `json:"reason,omitempty"` // "draining", "cap", "stale_epoch", ...
}

// RequestRelease returns a provider slot when its logical request ends.
// If the host connection drops, Go releases all of that host's slots.
type RequestRelease struct {
	Kind      string `json:"kind"` // "request_release"
	ID        string `json:"id"`
	AgentID   string `json:"agentId"`
	RequestID string `json:"requestId"`
}

// Delivery asks a host session to consume one durable room post. The host
// appends its delivery marker and the native user entry, in that order, and
// replies only once both are durable (Ashgrove S1b as ruled).
type Delivery struct {
	Kind       string `json:"kind"` // "delivery"
	ID         string `json:"id"`
	AgentID    string `json:"agentId"`
	Epoch      uint64 `json:"epoch"`
	RoomSeq    int64  `json:"roomSeq"`
	DeliveryID string `json:"deliveryId"`
	Text       string `json:"text"`
}

// DeliveryAck confirms the marker/user-entry pair for one Delivery is
// durable. Go advances deliveredThrough only on this acknowledgement.
type DeliveryAck struct {
	Kind          string `json:"kind"` // "delivery_ack"
	Re            string `json:"re"`
	AgentID       string `json:"agentId"`
	Epoch         uint64 `json:"epoch"`
	RoomSeq       int64  `json:"roomSeq"`
	DeliveryID    string `json:"deliveryId"`
	MarkerEntryID string `json:"markerEntryId"`
	UserEntryID   string `json:"userEntryId"`
}

// Abort asks the host to abort one session's current turn.
type Abort struct {
	Kind    string `json:"kind"` // "abort"
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
}

// Drain tells every session in a host that no new model requests may start.
// It is a broadcast control frame and intentionally has no request id.
type Drain struct {
	Kind string `json:"kind"` // "drain"
}

// SessionCloseAck answers SessionClose.
type SessionCloseAck struct {
	Kind    string `json:"kind"` // "session_close_ack"
	Re      string `json:"re"`
	AgentID string `json:"agentId"`
	Epoch   uint64 `json:"epoch"`
	Error   string `json:"error,omitempty"`
}

// NativeRPC carries one native RPC frame for a session without interpreting
// it in the host protocol. The enclosing host connection routes replies and
// pushed session frames independently.
type NativeRPC struct {
	Kind    string          `json:"kind"` // "native_rpc"
	AgentID string          `json:"agentId"`
	Epoch   uint64          `json:"epoch"`
	Frame   json.RawMessage `json:"frame"`
}

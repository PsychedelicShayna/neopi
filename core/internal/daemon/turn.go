package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"neocore/internal/journal"
	"neocore/internal/lease"
	"neocore/internal/modelport"
	"neocore/internal/roomlog"
)

// runTurn makes its input and turn marker durable before invoking the
// engine. Stream events are provisional; only done.Message is journaled,
// and done reaches viewers only after its speech row is durable.
func (d *Daemon) runTurn(ag *agentState, pr postReq) {
	room := d.roomByID(ag.roomID)
	unrecovered := ag.lease == nil
	if err := d.holdLease(ag); err != nil {
		var inUse *lease.InUseError
		if !errors.As(err, &inUse) {
			d.setAgentState(ag, "storage_failed")
			return
		}
		d.setAgentState(ag, "in_use")
		by := "another process"
		if inUse.Holder.PID != 0 {
			by = fmt.Sprintf("process %d", inUse.Holder.PID)
		}
		if room != nil {
			_, _ = d.appendRoom(room, roomNotice(ag, pr.originSeq,
				fmt.Sprintf("%s did not run: its session file is in use by %s", ag.name, by)))
		}
		return
	}
	if unrecovered {
		if err := d.recoverAgent(ag); err != nil {
			d.setAgentState(ag, "storage_failed")
			return
		}
		// The pull may have used a stale registry cursor while this
		// journal was held elsewhere. Recovery just derived its durable
		// cursor; never process an already-consumed post a second time.
		if pr.originSeq <= ag.deliveredThrough {
			d.setAgentState(ag, "idle")
			return
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	d.mu.Lock()
	if d.closing {
		d.mu.Unlock()
		cancel()
		return
	}
	ag.turnCancel = cancel
	ag.state, ag.lastErrorClass = "running", ""
	d.mu.Unlock()
	endState := "idle"
	defer func() {
		cancel()
		d.mu.Lock()
		ag.turnCancel = nil
		ag.state = endState
		d.mu.Unlock()
		// Ends (and withdraws, on failure) any still-provisional preview.
		d.agentFrame(ag, []byte(`{"type":"agent_end"}`))
	}()
	d.agentFrame(ag, []byte(`{"type":"agent_start"}`))

	jw, err := d.openJournal(ag)
	if err != nil {
		endState = "storage_failed"
		return
	}
	scan, err := journal.Scan(ag.journalPath)
	if err != nil {
		endState = "storage_failed"
		return
	}
	leaf := scan.Leaf()
	appendEntry := func(entry map[string]any) (string, error) {
		id := newID("e", d.seq.Add(1))
		entry["id"], entry["timestamp"] = id, now()
		if leaf == "" {
			entry["parentId"] = nil
		} else {
			entry["parentId"] = leaf
		}
		raw, err := journal.MarshalJSON(entry)
		if err != nil {
			return "", err
		}
		if _, err := jw.Append(raw); err != nil {
			return "", err
		}
		leaf = id
		return id, nil
	}
	marker := func(kind string, data any) error {
		_, err := appendEntry(map[string]any{"type": "custom", "customType": kind, "data": data})
		return err
	}
	turnID := newID("turn", d.seq.Add(1))
	if _, err := appendEntry(map[string]any{"type": "message", "message": map[string]any{
		"role": "user", "content": pr.text, "timestamp": unixMillis(),
	}}); err != nil {
		endState = "storage_failed"
		return
	}
	if err := marker("neocore.turn", map[string]any{
		"turnId": turnID, "roomId": ag.roomID, "membershipId": ag.membershipID, "originSeq": pr.originSeq,
	}); err != nil {
		endState = "storage_failed"
		return
	}
	if err := jw.Sync(); err != nil {
		endState = "storage_failed"
		return
	}
	if ag.membershipID != "" {
		if err := d.reg.SetDeliveredThrough(ag.membershipID, pr.originSeq); err != nil {
			endState = "storage_failed"
			return
		}
	}
	ag.deliveredThrough = pr.originSeq

	// Include the just-committed input and turn marker in reconstruction.
	scan, err = journal.Scan(ag.journalPath)
	if err != nil {
		endState = "storage_failed"
		return
	}
	result, stepErr := d.engine.StepWithEvents(ctx, scan, func(ev modelport.Event) {
		if !ev.Terminal() {
			d.agentFrame(ag, streamUpdate(ev))
		}
	})
	if stepErr != nil || result.Failure != nil {
		class, text := "stream_broken", ""
		if stepErr != nil {
			text = stepErr.Error()
			if errors.Is(stepErr, context.Canceled) || ctx.Err() != nil {
				class = modelport.ClassAborted
			}
		}
		if result.Failure != nil {
			class, text = result.Failure.Class, result.Failure.Text
		}
		d.mu.Lock()
		ag.lastErrorClass = class
		d.mu.Unlock()
		if len(result.Usage) > 0 {
			provider, model, found := strings.Cut(d.cfg.ModelID, "/")
			if !found {
				model, provider = d.cfg.ModelID, ""
			}
			if _, err := appendEntry(map[string]any{
				"type": "model_usage", "purpose": "native:model-error",
				"api": "pi-native", "provider": provider, "model": model,
				"usage": result.Usage, "stopReason": "error", "errorMessage": text,
			}); err != nil {
				endState = "storage_failed"
				return
			}
		}
		kind := "neocore.turn_end"
		endState = "failed"
		if stepErr != nil || class == modelport.ClassAborted {
			kind, endState = "neocore.interrupted", "interrupted"
		}
		if err := marker(kind, map[string]any{"turnId": turnID, "errorClass": class, "error": text}); err != nil {
			endState = "storage_failed"
			return
		}
		if err := jw.Sync(); err != nil {
			endState = "storage_failed"
			return
		}
		d.agentFrame(ag, streamUpdate(modelport.Event{Type: modelport.EventError,
			Failure: &modelport.Failure{Class: class, Text: text, Usage: result.Usage}}))
		return
	}

	// Embed the terminal message without decoding/remarshaling its fields.
	// Compact only JSON whitespace so every journal entry remains one line.
	var compact bytes.Buffer
	if err := json.Compact(&compact, result.Message); err != nil {
		endState = "interrupted"
		return
	}
	aid := newID("e", d.seq.Add(1))
	header := map[string]any{"type": "message", "id": aid, "timestamp": now(), "parentId": nil}
	if leaf != "" {
		header["parentId"] = leaf
	}
	envelope, err := journal.MarshalJSON(header)
	if err != nil {
		endState = "storage_failed"
		return
	}
	raw := append(envelope[:len(envelope)-1], []byte(`,"message":`)...)
	raw = append(raw, compact.Bytes()...)
	raw = append(raw, '}')
	if _, err := jw.Append(raw); err != nil {
		endState = "storage_failed"
		return
	}
	leaf = aid
	text := strings.Join(result.Texts, "")
	pd := publishData{EntryID: aid, RoomID: ag.roomID, MembershipID: ag.membershipID,
		OriginSeq: pr.originSeq, Projector: 1, Sha256: sha256Hex([]byte(text)), Text: text}
	if err := marker("neocore.publish", pd); err != nil {
		endState = "storage_failed"
		return
	}
	if err := jw.Sync(); err != nil {
		endState = "storage_failed"
		return
	}
	if room != nil {
		if _, err := d.appendRoom(room, speechRow(ag, pr.originSeq, aid, text)); err != nil {
			endState = "storage_failed"
			return
		}
	}
	// Only now is the preview replaced by the committed room message.
	d.agentFrame(ag, streamUpdate(modelport.Event{Type: modelport.EventDone, Message: result.Message}))
	if err := marker("neocore.turn_end", map[string]any{"turnId": turnID}); err != nil {
		endState = "storage_failed"
		return
	}
	if err := jw.Sync(); err != nil {
		endState = "storage_failed"
	}
}

// streamUpdate carries the event's own content index (not the fake
// engine's old hard-coded index 0) and explicit raw argument deltas.
func streamUpdate(ev modelport.Event) []byte {
	event := map[string]any{"type": ev.Type}
	switch ev.Type {
	case modelport.EventTextStart, modelport.EventTextDelta, modelport.EventTextEnd,
		modelport.EventThinkingStart, modelport.EventThinkingDelta, modelport.EventThinkingEnd,
		modelport.EventToolCallStart, modelport.EventToolCallDelta, modelport.EventToolCallEnd,
		modelport.EventImageEnd:
		event["contentIndex"] = ev.ContentIndex
	}
	if ev.Delta != "" {
		event["delta"] = ev.Delta
	}
	if ev.ToolCallID != "" {
		event["id"], event["name"] = ev.ToolCallID, ev.ToolName
	}
	if ev.Failure != nil {
		event["errorClass"], event["error"] = ev.Failure.Class, ev.Failure.Text
	}
	var message any = map[string]string{"role": "assistant"}
	if len(ev.Message) > 0 {
		message = ev.Message
	}
	return mustJSON(map[string]any{
		"type": "message_update", "message": message, "assistantMessageEvent": event,
	})
}

func unixMillis() int64 { return time.Now().UnixMilli() }

func roomNotice(ag *agentState, originSeq int64, text string) roomlog.Event {
	return roomlog.Event{
		Kind: "notice", AgentID: ag.id, OriginSeq: originSeq, Timestamp: now(),
		Payload: mustJSON(map[string]string{"text": text}),
	}
}

func speechRow(ag *agentState, originSeq int64, entryID, text string) roomlog.Event {
	return roomlog.Event{
		Kind: "speech", AgentID: ag.id, EntryID: entryID, OriginSeq: originSeq,
		MembershipID: ag.membershipID, Timestamp: now(),
		Payload: mustJSON(map[string]string{"text": text}),
	}
}

// opAgentAbort acknowledges the request to cancel a foreground turn. The
// terminal state is sent separately when the actor settles it durably.
func (d *Daemon) opAgentAbort(c *conn, f frame) (any, error) {
	d.mu.Lock()
	ag := d.agents[f.Agent]
	d.mu.Unlock()
	if ag == nil && f.Room != "" {
		ag = d.agentByRoom(f.Room)
	}
	if ag == nil || !d.mayRoom(c, ag.roomID, "see") {
		return nil, fmt.Errorf("unknown agent %q", f.Agent)
	}
	if !c.owner {
		ok, err := d.reg.HasGrant(c.principal, "agent", ag.id, "control")
		if err != nil || !ok {
			return nil, errForbidden
		}
	}
	d.mu.Lock()
	cancel := ag.turnCancel
	d.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return map[string]any{"agent": ag.id, "abortRequested": cancel != nil}, nil
}

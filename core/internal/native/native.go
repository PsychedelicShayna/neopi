// Package native implements the N1 goroutine-native engine.
//
// It is deliberately independent of the daemon's actor and journal writers:
// callers pass a scanned journal, this package reconstructs the active
// branch into model messages, builds one pi-native request body, and pulls
// one modelport stream to its terminal event. It does not append to a
// journal, execute tools, publish speech, or decide whether a turn may run.
package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"neocore/internal/journal"
	"neocore/internal/modelport"
)

const (
	customTypePrewalkPlan     = "prewalk-plan"
	customTypeVibeModeContext = "vibe-mode-context"
	customTypeRewindReport    = "rewind-report"
)

// Engine is a talk-only native agent engine backed by one model port.
type Engine struct {
	Port         modelport.Port
	ModelID      string
	SystemPrompt string
	Tools        []json.RawMessage
}

// Name identifies this engine on agent rows.
func (e *Engine) Name() string { return "native" }

// UnsupportedError names a journal entry or message that the narrow N1
// reconstructor cannot faithfully include in a model request.
type UnsupportedError struct {
	EntryID   string
	EntryType string
	Role      string
	Reason    string
}

func (e *UnsupportedError) Error() string {
	subject := e.EntryType
	if e.Role != "" {
		subject += "/" + e.Role
	}
	if subject == "" {
		subject = "entry"
	}
	return fmt.Sprintf("native: unsupported journal entry %s (%s): %s", e.EntryID, subject, e.Reason)
}

// Result is one completed native model step. A terminal provider failure is
// returned as Failure with a nil error; transport/context failures return an
// error and no Message that may be journaled.
type Result struct {
	// Message is done.Message verbatim. It is set only for a completed reply.
	Message json.RawMessage
	// Texts are the completed message's text blocks, in content order.
	Texts []string
	// Preview is the accumulated text_delta text by content index. It is a
	// live-preview artifact; Message remains authoritative.
	Preview []string
	// Usage is the usage object from the completed message or terminal
	// failure, when the port supplied one.
	Usage json.RawMessage
	// Failure is set only for a terminal provider failure.
	Failure *modelport.Failure
}

type entryEnvelope struct {
	Message json.RawMessage `json:"message"`

	CustomType         string          `json:"customType"`
	Content            json.RawMessage `json:"content"`
	Details            json.RawMessage `json:"details"`
	Display            bool            `json:"display"`
	Attribution        json.RawMessage `json:"attribution"`
	ExcludeFromContext bool            `json:"excludeFromContext"`

	Summary          string          `json:"summary"`
	ShortSummary     string          `json:"shortSummary"`
	FromID           string          `json:"fromId"`
	FirstKeptEntryID string          `json:"firstKeptEntryId"`
	TokensBefore     int64           `json:"tokensBefore"`
	TokensAfter      *int64          `json:"tokensAfter"`
	Method           string          `json:"method"`
	Warning          string          `json:"warning"`
	PreserveData     json.RawMessage `json:"preserveData"`
}

type messageProbe struct {
	Role          string          `json:"role"`
	StopReason    string          `json:"stopReason"`
	Content       json.RawMessage `json:"content"`
	RetryRecovery bool            `json:"retryRecovery"`
}

// Branch returns the active root-to-leaf ancestry from a scanned journal.
func Branch(scan *journal.ScanResult) ([]journal.Scanned, error) {
	if scan == nil {
		return nil, errors.New("native: nil journal scan")
	}
	if len(scan.Entries) == 0 {
		return nil, nil
	}
	byID := make(map[string]journal.Scanned, len(scan.Entries))
	for _, entry := range scan.Entries {
		if _, exists := byID[entry.Base.ID]; exists {
			return nil, fmt.Errorf("native: duplicate journal entry id %q", entry.Base.ID)
		}
		byID[entry.Base.ID] = entry
	}
	leafID := scan.Leaf()
	if leafID == "" {
		return nil, nil
	}
	cur, ok := byID[leafID]
	if !ok {
		return nil, fmt.Errorf("native: journal leaf %q not found", leafID)
	}

	var reversed []journal.Scanned
	seen := make(map[string]bool)
	for {
		if seen[cur.Base.ID] {
			return nil, fmt.Errorf("native: journal parent cycle at entry %q", cur.Base.ID)
		}
		seen[cur.Base.ID] = true
		reversed = append(reversed, cur)
		if cur.Base.ParentID == nil {
			break
		}
		parentID := *cur.Base.ParentID
		parent, ok := byID[parentID]
		if !ok {
			return nil, fmt.Errorf("native: journal entry %q parent %q not found", cur.Base.ID, parentID)
		}
		cur = parent
	}
	for i, j := 0, len(reversed)-1; i < j; i, j = i+1, j-1 {
		reversed[i], reversed[j] = reversed[j], reversed[i]
	}
	return reversed, nil
}

// Reconstruct builds the AgentMessage list for the active branch. It matches
// the model-visible part of buildSessionContext for the standard entry types
// N1 supports, including the latest plain compaction and reset boundaries.
// Entries it cannot faithfully reconstruct are refused by name rather than
// dropped.
func Reconstruct(scan *journal.ScanResult) ([]json.RawMessage, error) {
	path, err := Branch(scan)
	if err != nil {
		return nil, err
	}
	if len(path) == 0 {
		return nil, nil
	}

	resetIdx := -1
	compactionIdx := -1
	var compaction *entryEnvelope
	for i, entry := range path {
		switch entry.Base.Type {
		case "reset_boundary":
			resetIdx = i
		case "compaction":
			env, err := decodeEnvelope(entry)
			if err != nil {
				return nil, err
			}
			compactionIdx = i
			compaction = env
		}
	}

	// A reset boundary after the latest compaction wins over it.  A reset
	// before it is superseded by the compaction's own retained tail.
	if resetIdx > compactionIdx {
		return reconstructEntries(path[resetIdx+1:], path)
	}
	if compaction == nil {
		return reconstructEntries(path, path)
	}
	if err := validatePlainCompaction(path[compactionIdx], compaction); err != nil {
		return nil, err
	}
	firstKeptIdx := indexOfEntry(path, compaction.FirstKeptEntryID)
	if firstKeptIdx < 0 || firstKeptIdx > compactionIdx {
		return nil, &UnsupportedError{
			EntryID:   path[compactionIdx].Base.ID,
			EntryType: "compaction",
			Reason:    fmt.Sprintf("first kept entry %q is not on the active branch before compaction", compaction.FirstKeptEntryID),
		}
	}

	messages := make([]json.RawMessage, 0, len(path)-firstKeptIdx+1)
	summary, err := compactionSummaryAgentMessage(path[compactionIdx], compaction)
	if err != nil {
		return nil, err
	}
	messages = append(messages, summary)
	kept, err := reconstructEntries(path[firstKeptIdx:], path)
	if err != nil {
		return nil, err
	}
	return append(messages, kept...), nil
}

func indexOfEntry(path []journal.Scanned, id string) int {
	for i, entry := range path {
		if entry.Base.ID == id {
			return i
		}
	}
	return -1
}

func validatePlainCompaction(entry journal.Scanned, env *entryEnvelope) error {
	preserve := bytes.TrimSpace(env.PreserveData)
	hasPreserve := len(preserve) > 0 && !bytes.Equal(preserve, []byte("null")) && !bytes.Equal(preserve, []byte("{}"))
	if hasPreserve {
		return &UnsupportedError{
			EntryID: entry.Base.ID, EntryType: entry.Base.Type,
			Reason: "provider-native or snapcompact compaction replay is not reconstructed by N1",
		}
	}
	// Nightly restores the latest authoritative request verbatim when it
	// predates the retained tail for this kind (session-context.ts). N1 does
	// not reconstruct that restoration yet, so refuse it rather than silently
	// dropping the user's task.
	var details struct {
		Kind string `json:"kind"`
	}
	if len(env.Details) > 0 {
		_ = json.Unmarshal(env.Details, &details)
	}
	if details.Kind == "experimental-context-rollover" {
		return &UnsupportedError{
			EntryID: entry.Base.ID, EntryType: entry.Base.Type,
			Reason: "experimental context rollover compaction is not reconstructed by N1",
		}
	}
	switch env.Method {
	case "", "soft":
		return nil
	default:
		return &UnsupportedError{
			EntryID: entry.Base.ID, EntryType: entry.Base.Type,
			Reason: fmt.Sprintf("compaction method %q is not reconstructed by N1", env.Method),
		}
	}
}

func reconstructEntries(entries, fullPath []journal.Scanned) ([]json.RawMessage, error) {
	// A branch_summary immediately followed by its rewind report contributes
	// only the report to model context, matching buildSessionContext.
	rewindSummaryIDs := make(map[string]bool)
	for i := 1; i < len(fullPath); i++ {
		entry, prev := fullPath[i], fullPath[i-1]
		if entry.Base.Type != "custom_message" || prev.Base.Type != "branch_summary" {
			continue
		}
		env, err := decodeEnvelope(entry)
		if err == nil && env.CustomType == customTypeRewindReport {
			rewindSummaryIDs[prev.Base.ID] = true
		}
	}

	messages := make([]json.RawMessage, 0, len(entries))
	for _, entry := range entries {
		msg, include, err := agentMessageFromEntry(entry, rewindSummaryIDs)
		if err != nil {
			return nil, err
		}
		if include {
			messages = append(messages, msg)
		}
	}
	return messages, nil
}

func agentMessageFromEntry(entry journal.Scanned, rewindSummaryIDs map[string]bool) (json.RawMessage, bool, error) {
	switch entry.Base.Type {
	case "message":
		env, err := decodeEnvelope(entry)
		if err != nil {
			return nil, false, err
		}
		if len(env.Message) == 0 {
			return nil, false, fmt.Errorf("native: journal entry %q has no message", entry.Base.ID)
		}
		var probe messageProbe
		if err := json.Unmarshal(env.Message, &probe); err != nil {
			return nil, false, fmt.Errorf("native: journal entry %q message does not parse: %w", entry.Base.ID, err)
		}
		switch probe.Role {
		case "user", "developer", "assistant", "toolResult", "custom", "hookMessage", "branchSummary", "compactionSummary":
		default:
			return nil, false, &UnsupportedError{
				EntryID: entry.Base.ID, EntryType: entry.Base.Type, Role: probe.Role,
				Reason: "message role is outside the standard N1 message set",
			}
		}
		if probe.Role == "assistant" && (probe.RetryRecovery || isEmptyErrorTurn(probe)) {
			return nil, false, nil
		}
		return append(json.RawMessage(nil), env.Message...), true, nil

	case "custom_message":
		env, err := decodeEnvelope(entry)
		if err != nil {
			return nil, false, err
		}
		if env.ExcludeFromContext || env.CustomType == customTypePrewalkPlan || env.CustomType == customTypeVibeModeContext {
			return nil, false, nil
		}
		ts, err := entryTimestampMillis(entry)
		if err != nil {
			return nil, false, err
		}
		msg := orderedObject(
			field{"role", jsonString("custom")},
			field{"customType", jsonString(customTypeOrDefault(env.CustomType))},
			field{"content", rawOrFallback(env.Content, jsonString(""))},
			field{"display", rawBool(env.Display)},
		)
		if len(env.Details) > 0 {
			msg = appendField(msg, "details", env.Details)
		}
		if len(env.Attribution) > 0 {
			msg = appendField(msg, "attribution", env.Attribution)
		}
		msg = appendField(msg, "timestamp", jsonNumber(ts))
		return msg, true, nil

	case "branch_summary":
		if rewindSummaryIDs[entry.Base.ID] {
			return nil, false, nil
		}
		env, err := decodeEnvelope(entry)
		if err != nil {
			return nil, false, err
		}
		if env.Summary == "" {
			return nil, false, nil
		}
		ts, err := entryTimestampMillis(entry)
		if err != nil {
			return nil, false, err
		}
		return orderedObject(
			field{"role", jsonString("branchSummary")},
			field{"summary", jsonString(env.Summary)},
			field{"fromId", jsonString(env.FromID)},
			field{"timestamp", jsonNumber(ts)},
		), true, nil

	case "compaction":
		// Only the selected latest compaction contributes a summary, and the
		// caller handles it. Older compaction entries in the retained tail
		// are superseded.
		return nil, false, nil

	case "custom", "model_change", "thinking_level_change", "service_tier_change",
		"model_usage", "label", "title_change", "ttsr_injection", "credential_pin",
		"session_init", "mode_change", "reset_boundary":
		// Settings/bookkeeping only; none of these contributes a message.
		return nil, false, nil

	default:
		return nil, false, &UnsupportedError{
			EntryID: entry.Base.ID, EntryType: entry.Base.Type,
			Reason: "entry type is not reconstructed by N1",
		}
	}
}

func compactionSummaryAgentMessage(entry journal.Scanned, env *entryEnvelope) (json.RawMessage, error) {
	ts, err := entryTimestampMillis(entry)
	if err != nil {
		return nil, err
	}
	msg := orderedObject(
		field{"role", jsonString("compactionSummary")},
		field{"summary", jsonString(env.Summary)},
	)
	if env.ShortSummary != "" {
		msg = appendField(msg, "shortSummary", jsonString(env.ShortSummary))
	}
	msg = appendField(msg, "tokensBefore", jsonNumber(env.TokensBefore))
	if env.TokensAfter != nil {
		msg = appendField(msg, "tokensAfter", jsonNumber(*env.TokensAfter))
	}
	if env.Method != "" {
		msg = appendField(msg, "method", jsonString(env.Method))
	}
	if env.Warning != "" {
		msg = appendField(msg, "warning", jsonString(env.Warning))
	}
	msg = appendField(msg, "timestamp", jsonNumber(ts))
	return msg, nil
}

func decodeEnvelope(entry journal.Scanned) (*entryEnvelope, error) {
	var env entryEnvelope
	if err := json.Unmarshal(entry.Raw, &env); err != nil {
		return nil, fmt.Errorf("native: journal entry %q does not parse: %w", entry.Base.ID, err)
	}
	return &env, nil
}

func entryTimestampMillis(entry journal.Scanned) (int64, error) {
	t, err := time.Parse(time.RFC3339Nano, entry.Base.Timestamp)
	if err != nil {
		return 0, fmt.Errorf("native: journal entry %q has unparseable timestamp %q: %w", entry.Base.ID, entry.Base.Timestamp, err)
	}
	return t.UnixMilli(), nil
}

func isEmptyErrorTurn(probe messageProbe) bool {
	if probe.StopReason != "error" || len(probe.Content) == 0 {
		return probe.StopReason == "error" && len(probe.Content) == 0
	}
	var blocks []struct {
		Type              string `json:"type"`
		Text              string `json:"text"`
		Thinking          string `json:"thinking"`
		ThinkingSignature string `json:"thinkingSignature"`
		Data              string `json:"data"`
	}
	if err := json.Unmarshal(probe.Content, &blocks); err != nil {
		return false // Unknown content is never silently discarded.
	}
	for _, block := range blocks {
		switch block.Type {
		case "text":
			if strings.TrimSpace(block.Text) != "" {
				return false
			}
		case "thinking":
			if strings.TrimSpace(block.Thinking) != "" || strings.TrimSpace(block.ThinkingSignature) != "" {
				return false
			}
		case "redactedThinking":
			if strings.TrimSpace(block.Data) != "" {
				return false
			}
		case "toolCall":
			return false
		case "fallback":
			continue
		default:
			return false // Unknown/new content counts as a real turn.
		}
	}
	return true
}

// ConvertMessages converts reconstructed AgentMessages to the canonical
// pi-ai messages expected in a pi-native Context. Summary messages keep
// their summary text verbatim; JS prompt-asset framing belongs to the
// daemon service when it becomes the renderer for these roles.
func ConvertMessages(messages []json.RawMessage) ([]json.RawMessage, error) {
	out := make([]json.RawMessage, 0, len(messages))
	for _, raw := range messages {
		converted, include, err := convertMessage(raw)
		if err != nil {
			return nil, err
		}
		if include {
			out = append(out, converted)
		}
	}
	return out, nil
}

func convertMessage(raw json.RawMessage) (json.RawMessage, bool, error) {
	var probe struct {
		Role               string          `json:"role"`
		Content            json.RawMessage `json:"content"`
		Summary            string          `json:"summary"`
		Attribution        json.RawMessage `json:"attribution"`
		Timestamp          json.RawMessage `json:"timestamp"`
		ExcludeFromContext bool            `json:"excludeFromContext"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, false, fmt.Errorf("native: agent message does not parse: %w", err)
	}
	switch probe.Role {
	case "user":
		return withDefaultAttribution(raw, "user"), true, nil
	case "developer":
		return withDefaultAttribution(raw, "agent"), true, nil
	case "assistant":
		return append(json.RawMessage(nil), raw...), true, nil
	case "toolResult":
		converted, err := convertToolResult(raw)
		return converted, err == nil, err
	case "custom", "hookMessage":
		if probe.ExcludeFromContext {
			return nil, false, nil
		}
		content := probe.Content
		var s string
		if err := json.Unmarshal(content, &s); err == nil {
			content = mustRaw([]map[string]string{{"type": "text", "text": s}})
		}
		msg := orderedObject(
			field{"role", jsonString("developer")},
			field{"content", rawOrFallback(content, jsonString(""))},
		)
		if len(probe.Attribution) > 0 {
			msg = appendField(msg, "attribution", probe.Attribution)
		}
		if len(probe.Timestamp) > 0 {
			msg = appendField(msg, "timestamp", probe.Timestamp)
		}
		return msg, true, nil
	case "branchSummary":
		msg := orderedObject(
			field{"role", jsonString("user")},
			field{"content", mustRaw([]map[string]string{{"type": "text", "text": probe.Summary}})},
			field{"attribution", jsonString("agent")},
		)
		if len(probe.Timestamp) > 0 {
			msg = appendField(msg, "historyRewriteAt", probe.Timestamp)
			msg = appendField(msg, "timestamp", probe.Timestamp)
		}
		return msg, true, nil
	case "compactionSummary":
		msg := orderedObject(
			field{"role", jsonString("user")},
			field{"content", mustRaw([]map[string]string{{"type": "text", "text": probe.Summary}})},
			field{"attribution", jsonString("agent")},
		)
		if len(probe.Timestamp) > 0 {
			msg = appendField(msg, "historyRewriteAt", probe.Timestamp)
			msg = appendField(msg, "timestamp", probe.Timestamp)
		}
		return msg, true, nil
	default:
		return nil, false, &UnsupportedError{
			EntryType: "message", Role: probe.Role,
			Reason: "agent message role is outside the standard N1 conversion set",
		}
	}
}

func convertToolResult(raw json.RawMessage) (json.RawMessage, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, err
	}
	if _, ok := obj["attribution"]; !ok {
		obj["attribution"] = jsonString("agent")
	}
	if _, pruned := obj["prunedAt"]; pruned {
		var blocks []json.RawMessage
		if err := json.Unmarshal(obj["content"], &blocks); err == nil {
			var texts []string
			firstText := -1
			for i, block := range blocks {
				var b struct {
					Type string `json:"type"`
					Text string `json:"text"`
				}
				if err := json.Unmarshal(block, &b); err == nil && b.Type == "text" {
					if firstText < 0 {
						firstText = i
					}
					texts = append(texts, b.Text)
				}
			}
			joined := strings.Join(texts, "")
			if joined == "" {
				joined = "[Output truncated]"
			}
			content := make([]json.RawMessage, 0, len(blocks)+1)
			if firstText < 0 {
				content = append(content, mustRaw(map[string]string{"type": "text", "text": joined}))
			}
			for i, block := range blocks {
				var b struct {
					Type string `json:"type"`
				}
				_ = json.Unmarshal(block, &b)
				if b.Type != "text" {
					content = append(content, block)
				} else if i == firstText {
					content = append(content, mustRaw(map[string]string{"type": "text", "text": joined}))
				}
			}
			contentRaw, err := marshalJSON(content)
			if err != nil {
				return nil, err
			}
			obj["content"] = contentRaw
		}
	}
	return marshalJSON(obj)
}

func withDefaultAttribution(raw json.RawMessage, attribution string) json.RawMessage {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return append(json.RawMessage(nil), raw...)
	}
	if _, ok := obj["attribution"]; !ok {
		obj["attribution"] = jsonString(attribution)
	}
	out, err := marshalJSON(obj)
	if err != nil {
		return append(json.RawMessage(nil), raw...)
	}
	return out
}

// BuildRequest builds one pi-native request body from reconstructed agent
// messages. The engine's SystemPrompt is supplied by configuration for N1;
// the render endpoint replaces that source later without changing the port.
func (e *Engine) BuildRequest(agentMessages []json.RawMessage) ([]byte, error) {
	messages, err := ConvertMessages(agentMessages)
	if err != nil {
		return nil, err
	}
	ctx := orderedObject()
	if e.SystemPrompt != "" {
		ctx = appendField(ctx, "systemPrompt", mustRaw([]string{e.SystemPrompt}))
	}
	ctx = appendField(ctx, "messages", mustRaw(messages))
	if len(e.Tools) > 0 {
		ctx = appendField(ctx, "tools", mustRaw(e.Tools))
	}
	body := orderedObject(
		field{"modelId", jsonString(e.ModelID)},
		field{"context", ctx},
		field{"options", mustRaw(struct{}{})},
	)
	return body, nil
}

// Step reconstructs the active branch, sends exactly one model request, and
// pulls the reply to its terminal event. It journals nothing: on Done the
// caller journals Result.Message verbatim. A broken or cancelled stream
// returns an error and a zero Message, so partial output cannot be
// journaled by accident.
// EventHandler receives stream events in production order as Step pulls
// them. It is called synchronously before Step processes each event, so a
// caller may forward provisional previews; the terminal done event is
// delivered here too, and callers that must not show "done" until their
// own publication lands should defer it themselves.
type EventHandler func(modelport.Event)

// Step runs one step without interim event forwarding.
func (e *Engine) Step(ctx context.Context, scan *journal.ScanResult) (Result, error) {
	return e.StepWithEvents(ctx, scan, nil)
}

// StepWithEvents is Step with an event observer (nil allowed).
func (e *Engine) StepWithEvents(ctx context.Context, scan *journal.ScanResult, onEvent EventHandler) (Result, error) {
	if e.Port == nil {
		return Result{}, errors.New("native: no model port configured")
	}
	agentMessages, err := Reconstruct(scan)
	if err != nil {
		return Result{}, err
	}
	body, err := e.BuildRequest(agentMessages)
	if err != nil {
		return Result{}, err
	}
	stream, err := e.Port.Stream(ctx, body)
	if err != nil {
		return Result{}, fmt.Errorf("native: start model stream: %w", err)
	}
	defer func() { _ = stream.Close() }()

	previewByIndex := make(map[int]*strings.Builder)
	maxIndex := -1
	notePreview := func(index int, delta string) {
		if previewByIndex[index] == nil {
			previewByIndex[index] = &strings.Builder{}
		}
		previewByIndex[index].WriteString(delta)
		if index > maxIndex {
			maxIndex = index
		}
	}
	preview := func() []string {
		if maxIndex < 0 {
			return nil
		}
		out := make([]string, maxIndex+1)
		for i := range out {
			if b := previewByIndex[i]; b != nil {
				out[i] = b.String()
			}
		}
		return out
	}

	for {
		ev, err := stream.Next()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return Result{Preview: preview()}, errors.New("native: model stream ended before a terminal event")
			}
			return Result{Preview: preview()}, fmt.Errorf("native: model stream: %w", err)
		}
		if onEvent != nil {
			onEvent(ev)
		}
		switch ev.Type {
		case modelport.EventDone:
			texts, usage, err := doneTextsAndUsage(ev.Message)
			if err != nil {
				return Result{Preview: preview()}, err
			}
			return Result{
				Message: append(json.RawMessage(nil), ev.Message...),
				Texts:   texts,
				Preview: preview(),
				Usage:   usage,
			}, nil
		case modelport.EventError:
			if ev.Failure == nil {
				return Result{Preview: preview()}, errors.New("native: terminal error event carries no failure details")
			}
			result := Result{Preview: preview(), Failure: ev.Failure}
			result.Usage = append(json.RawMessage(nil), ev.Failure.Usage...)
			return result, nil
		case modelport.EventTextDelta:
			notePreview(ev.ContentIndex, ev.Delta)
		}
	}
}

func doneTextsAndUsage(message json.RawMessage) ([]string, json.RawMessage, error) {
	if len(message) == 0 {
		return nil, nil, errors.New("native: done event carries no message")
	}
	var decoded struct {
		Role    string `json:"role"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage json.RawMessage `json:"usage"`
	}
	if err := json.Unmarshal(message, &decoded); err != nil {
		return nil, nil, fmt.Errorf("native: done message does not parse: %w", err)
	}
	if decoded.Role != "assistant" {
		return nil, nil, fmt.Errorf("native: done event carries %q message, want assistant", decoded.Role)
	}
	texts := make([]string, 0, len(decoded.Content))
	for _, block := range decoded.Content {
		if block.Type == "text" {
			texts = append(texts, block.Text)
		}
	}
	return texts, append(json.RawMessage(nil), decoded.Usage...), nil
}

// --- small ordered-JSON helpers -------------------------------------------------
// Request and summary objects are built field by field so field order is
// deterministic in tests and request captures. Values are already JSON.

type field struct {
	name  string
	value json.RawMessage
}

func orderedObject(fields ...field) json.RawMessage {
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, f := range fields {
		if i > 0 {
			buf.WriteByte(',')
		}
		name, _ := marshalJSON(f.name)
		buf.Write(name)
		buf.WriteByte(':')
		buf.Write(f.value)
	}
	buf.WriteByte('}')
	return buf.Bytes()
}

func appendField(obj json.RawMessage, name string, value json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(obj)
	if len(trimmed) < 2 || trimmed[len(trimmed)-1] != '}' {
		return obj
	}
	nameRaw, _ := marshalJSON(name)
	var buf bytes.Buffer
	buf.Write(trimmed[:len(trimmed)-1])
	if len(trimmed) > 2 {
		buf.WriteByte(',')
	}
	buf.Write(nameRaw)
	buf.WriteByte(':')
	buf.Write(value)
	buf.WriteByte('}')
	return buf.Bytes()
}

func marshalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func mustRaw(v any) json.RawMessage {
	b, err := marshalJSON(v)
	if err != nil {
		panic(err) // only called with JSON-safe values built above
	}
	return b
}

func jsonString(s string) json.RawMessage { return mustRaw(s) }
func jsonNumber(n int64) json.RawMessage  { return mustRaw(n) }
func rawBool(b bool) json.RawMessage      { return mustRaw(b) }

func rawOrFallback(raw, fallback json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return fallback
	}
	return append(json.RawMessage(nil), raw...)
}

func customTypeOrDefault(s string) string {
	if s == "" {
		return "custom-message"
	}
	return s
}

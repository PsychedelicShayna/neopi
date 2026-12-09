package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"neocore/internal/journal"
	"neocore/internal/modelport"
	"neocore/internal/roomlog"
)

type observedScript struct {
	*modelport.Scripted
	begun chan struct{}
}

func (p *observedScript) Stream(ctx context.Context, body []byte) (modelport.Stream, error) {
	stream, err := p.Scripted.Stream(ctx, body)
	if err == nil {
		p.begun <- struct{}{}
	}
	return stream, err
}

func nativeWorld(t *testing.T, port modelport.Port) *world {
	t.Helper()
	d, err := Start(Config{Home: t.TempDir(), ID: "default", Sync: journal.SyncProcess,
		Port: port, ModelID: "fixture/talk", SystemPrompt: "Test configuration."})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	w := &world{d: d, owner: dialToken(t, d, d.Token())}
	res := w.owner.call("room.create", "", "", map[string]string{"title": "native", "agentName": "Native"})
	var created struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &created); err != nil || !res.OK {
		t.Fatalf("create: %+v %v", res, err)
	}
	w.room, w.agent = created.Room, created.Agent
	return w
}

func waitSignal(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for controlled operation")
	}
}

func waitAgent(t *testing.T, w *world, want string) map[string]string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		res := w.owner.call("agent.list", "", "", nil)
		var out struct {
			Agents []map[string]string `json:"agents"`
		}
		if err := json.Unmarshal(res.Payload, &out); err != nil || !res.OK {
			t.Fatalf("agent.list: %+v %v", res, err)
		}
		for _, a := range out.Agents {
			if a["id"] == w.agent && a["state"] == want {
				return a
			}
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("agent %s did not reach %s", w.agent, want)
	return nil
}

func assistantMessages(t *testing.T, d *Daemon, id string) []json.RawMessage {
	t.Helper()
	scan, err := journal.Scan(d.journalPath(id))
	if err != nil {
		t.Fatal(err)
	}
	var messages []json.RawMessage
	for _, entry := range scan.Entries {
		var env struct {
			Message json.RawMessage `json:"message"`
		}
		if err := json.Unmarshal(entry.Raw, &env); err != nil {
			t.Fatal(err)
		}
		var msg struct{ Role string }
		_ = json.Unmarshal(env.Message, &msg)
		if msg.Role == "assistant" {
			messages = append(messages, env.Message)
		}
	}
	return messages
}

func TestNativeTwoTurnsAndPublicationEventOrder(t *testing.T) {
	first := modelport.TextReply("first <block>", " & second")
	port := &modelport.Scripted{Replies: [][]modelport.Event{first, modelport.TextReply("next answer")}}
	w := nativeWorld(t, port)
	watcher := dialToken(t, w.d, w.d.Token())
	attachOwner(t, watcher, w.room)
	w.post(t, "first question", "first-op")
	frames := watcher.until(func(f frame) bool { return f.Op == "agent.frame" && decode(f).Type == "agent_end" })
	indices := map[int]bool{}
	speechAt, doneAt := -1, -1
	var eventTypes []string
	for i, f := range frames {
		if f.Op == "room.event" && decode(f).Kind == "speech" {
			speechAt = i
		}
		if f.Op != "agent.frame" {
			continue
		}
		var native struct {
			Type  string `json:"type"`
			Event struct {
				Type         string `json:"type"`
				ContentIndex int    `json:"contentIndex"`
			} `json:"assistantMessageEvent"`
		}
		if err := json.Unmarshal(f.Payload, &native); err != nil {
			t.Fatal(err)
		}
		if native.Type == "message_update" {
			eventTypes = append(eventTypes, native.Event.Type)
			if native.Event.Type == "text_start" {
				indices[native.Event.ContentIndex] = true
			}
			if native.Event.Type == "done" {
				doneAt = i
			}
		}
	}
	if len(eventTypes) == 0 || eventTypes[0] != "start" {
		t.Fatalf("stream event order = %v; start must be first", eventTypes)
	}
	if !indices[0] || !indices[1] {
		t.Fatalf("stream content indices = %v, want both original indices 0 and 1", indices)
	}
	if speechAt < 0 || doneAt <= speechAt {
		t.Fatalf("speech index %d, done index %d: done must follow the durable room row", speechAt, doneAt)
	}
	messages := assistantMessages(t, w.d, w.agent)
	if len(messages) != 1 || !bytes.Equal(messages[0], first[len(first)-1].Message) {
		t.Fatalf("journaled assistant message differs from done.Message: %s", messages)
	}
	w.post(t, "second question", "second-op")
	watcher.until(func(f frame) bool { return f.Op == "agent.frame" && decode(f).Type == "agent_end" })
	requests := port.Requests()
	if len(requests) != 2 {
		t.Fatalf("model requests = %d, want two", len(requests))
	}
	var request struct {
		Context struct {
			Messages []struct{ Role string } `json:"messages"`
		} `json:"context"`
	}
	if err := json.Unmarshal(requests[1], &request); err != nil {
		t.Fatal(err)
	}
	if len(request.Context.Messages) != 3 || request.Context.Messages[0].Role != "user" || request.Context.Messages[1].Role != "assistant" || request.Context.Messages[2].Role != "user" {
		t.Fatalf("second request does not contain the first exchange: %s", requests[1])
	}
}

func TestNativeAbortMidStreamDiscardsPartialAssistant(t *testing.T) {
	p := &observedScript{Scripted: &modelport.Scripted{
		Replies: [][]modelport.Event{modelport.TextReply("never commit this")}, Gate: make(chan struct{}),
	}, begun: make(chan struct{}, 1)}
	w := nativeWorld(t, p)
	w.post(t, "hello", "cancel-op")
	waitSignal(t, p.begun)
	// Release start, text_start, and a text_delta before cancelling.
	for range 3 {
		p.Gate <- struct{}{}
	}
	res := w.owner.call("agent.abort", w.room, w.agent, nil)
	if !res.OK {
		t.Fatalf("agent.abort: %+v", res)
	}
	state := waitAgent(t, w, "interrupted")
	if state["errorClass"] != modelport.ClassAborted {
		t.Fatalf("abort class = %q, want aborted", state["errorClass"])
	}
	if msgs := assistantMessages(t, w.d, w.agent); len(msgs) != 0 {
		t.Fatalf("partial assistant was journaled: %s", msgs)
	}
	if texts := roomSpeechTexts(scanRoom(t, w.d.cfg.Home, w.room)); len(texts) != 0 {
		t.Fatalf("partial assistant became room speech: %v", texts)
	}
}

func TestNativeBrokenStreamAndTerminalFailure(t *testing.T) {
	tests := []struct {
		name, state, class string
		events             []modelport.Event
		usage              json.RawMessage
	}{
		{name: "broken", state: "interrupted", class: "stream_broken", events: []modelport.Event{
			{Type: modelport.EventStart}, {Type: modelport.EventTextDelta, Delta: "uncommitted"},
		}},
		{name: "terminal", state: "failed", class: modelport.ClassUsageLimit,
			usage: json.RawMessage(`{"input":13,"output":0,"totalTokens":13}`)},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if tc.events == nil {
				tc.events = []modelport.Event{{Type: modelport.EventStart}, {Type: modelport.EventError,
					Failure: &modelport.Failure{Class: tc.class, Text: "fixture quota", Usage: tc.usage}}}
			}
			w := nativeWorld(t, &modelport.Scripted{Replies: [][]modelport.Event{tc.events}})
			w.post(t, "hello", "error-op")
			state := waitAgent(t, w, tc.state)
			if state["errorClass"] != tc.class {
				t.Fatalf("errorClass = %q, want %s", state["errorClass"], tc.class)
			}
			if msgs := assistantMessages(t, w.d, w.agent); len(msgs) != 0 {
				t.Fatalf("failed stream journaled an assistant message: %s", msgs)
			}
			if len(tc.usage) > 0 {
				scan, err := journal.Scan(w.d.journalPath(w.agent))
				if err != nil {
					t.Fatal(err)
				}
				found := false
				for _, e := range scan.Entries {
					var row struct {
						Type  string          `json:"type"`
						Usage json.RawMessage `json:"usage"`
					}
					_ = json.Unmarshal(e.Raw, &row)
					if row.Type == "model_usage" && bytes.Equal(row.Usage, tc.usage) {
						found = true
					}
				}
				if !found {
					t.Fatalf("failed attempt usage was not journaled: %s", tc.usage)
				}
			}
		})
	}
}

// Pause a real append after Write and before Sync. Concurrent delivery must
// wait for the room lock, then stop at Seq() unless the fsync succeeds.
func TestNextUndeliveredWaitsForRoomSync(t *testing.T) {
	for _, fails := range []bool{false, true} {
		name := "success"
		if fails {
			name = "failure"
		}
		t.Run(name, func(t *testing.T) {
			w := newWorld(t, nil)
			room := w.d.roomByID(w.room)
			ag := w.d.agentByRoom(w.room)
			entered, release := make(chan struct{}), make(chan struct{})
			room.mu.Lock()
			_ = room.log.Close()
			lg, err := roomlog.OpenWithSync(w.d.roomLogPath(w.room), func(f *os.File) error {
				close(entered)
				<-release
				if fails {
					return errors.New("injected fsync failure")
				}
				return f.Sync()
			})
			if err != nil {
				room.mu.Unlock()
				t.Fatal(err)
			}
			room.log = lg
			room.mu.Unlock()
			appended := make(chan error, 1)
			go func() {
				_, err := w.d.appendRoom(room, roomlog.Event{Kind: "post", Timestamp: now(),
					Payload: mustJSON(map[string]string{"text": "pending sync"})})
				appended <- err
			}()
			waitSignal(t, entered)
			type pull struct {
				post postReq
				ok   bool
				err  error
			}
			pulled := make(chan pull, 1)
			started := make(chan struct{})
			go func() {
				close(started)
				pr, ok, err := w.d.nextUndelivered(ag)
				pulled <- pull{pr, ok, err}
			}()
			waitSignal(t, started)
			select {
			case got := <-pulled:
				t.Fatalf("pull returned before the append's sync barrier: %+v", got)
			case <-time.After(20 * time.Millisecond):
			}
			close(release)
			if err := <-appended; (err != nil) != fails {
				t.Fatalf("append error = %v; injected failure %v", err, fails)
			}
			got := <-pulled
			if got.err != nil || got.ok == fails {
				t.Fatalf("pull after sync: %+v; injected failure %v", got, fails)
			}
			if got.ok && got.post.text != "pending sync" {
				t.Fatalf("pulled the wrong post: %+v", got)
			}
		})
	}
}

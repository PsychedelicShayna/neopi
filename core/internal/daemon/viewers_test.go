package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"neocore/internal/journal"
	"neocore/internal/lease"
	"neocore/internal/modelport"
	"neocore/internal/native"
)

// Canaries sit where a viewer without the journal grant must never look.
const (
	canaryOpID = "op-CANARY-client-id"
)

func dialToken(t *testing.T, d *Daemon, token string) *client {
	t.Helper()
	nc, err := Dial(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = nc.Close() })
	c := &client{t: t, nc: nc, sc: bufio.NewScanner(nc)}
	c.sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	_ = nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	if err := SendFrame(nc, frame{ID: "h", Kind: "req", Op: "hello", Token: token}); err != nil {
		t.Fatal(err)
	}
	if got := c.read(); !got.OK {
		t.Fatalf("hello rejected: %+v", got)
	}
	return c
}

// request sends one request and returns its id without reading anything,
// so the caller sees every frame that follows.
func (c *client) request(op, room string, payload any) string {
	c.t.Helper()
	c.next++
	id := "q" + strings.Repeat("x", c.next)
	var raw json.RawMessage
	if payload != nil {
		raw = mustJSON(payload)
	}
	if err := SendFrame(c.nc, frame{ID: id, Kind: "req", Op: op, Room: room, Payload: raw}); err != nil {
		c.t.Fatal(err)
	}
	return id
}

// until reads frames up to and including the first one done accepts.
func (c *client) until(done func(frame) bool) []frame {
	c.t.Helper()
	var out []frame
	for {
		f := c.read()
		out = append(out, f)
		if done(f) {
			return out
		}
	}
}

func isRes(id string) func(frame) bool {
	return func(f frame) bool { return f.Kind == "res" && f.Re == id }
}

type wire struct {
	Type   string `json:"type"`
	Kind   string `json:"kind"`
	State  string `json:"state"`
	Op     string `json:"op"`
	Text   string `json:"text"`
	Action string `json:"action"`
}

func decode(f frame) wire {
	var w wire
	_ = json.Unmarshal(f.Payload, &w)
	return w
}

func isState(state string) func(frame) bool {
	return func(f frame) bool {
		w := decode(f)
		return f.Op == "agent.frame" && w.Type == "agent_state" && w.State == state
	}
}

// summary reduces frames to a comparable trace: room rows by kind, agent
// frames by type and operation.
func summary(frames []frame) []string {
	var out []string
	for _, f := range frames {
		w := decode(f)
		switch f.Op {
		case "room.event":
			out = append(out, "row:"+w.Kind)
		case "agent.frame":
			switch w.Type {
			case "agent_state":
				out = append(out, "state:"+w.State)
			case "speech_preview":
				out = append(out, "preview:"+w.Op)
			default:
				out = append(out, "native:"+w.Type)
			}
		case "room.detached":
			out = append(out, "detached")
		}
	}
	return out
}

func assertTrace(t *testing.T, what string, frames []frame, want ...string) {
	t.Helper()
	got := summary(frames)
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("%s:\n got  %v\n want %v", what, got, want)
	}
}

type world struct {
	d           *Daemon
	owner       *client
	room, agent string
}

func newWorld(t *testing.T, eng Engine) *world {
	t.Helper()
	d, err := Start(Config{Home: t.TempDir(), ID: "default", Sync: journal.SyncProcess, Engine: eng})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	w := &world{d: d, owner: dialToken(t, d, d.Token())}
	res := w.owner.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main", "cwd": "/tmp"})
	var created struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &created); err != nil || !res.OK {
		t.Fatalf("create: %+v %v", res, err)
	}
	w.room, w.agent = created.Room, created.Agent
	return w
}

func (w *world) principal(t *testing.T, name string) string {
	t.Helper()
	res := w.owner.call("principal.create", "", "", map[string]string{"name": name})
	var out struct{ Token string }
	if err := json.Unmarshal(res.Payload, &out); err != nil || !res.OK || out.Token == "" {
		t.Fatalf("principal.create: %+v %v", res, err)
	}
	return out.Token
}

func (w *world) grant(t *testing.T, principal, targetKind, target, kind string, on bool) {
	t.Helper()
	res := w.owner.call("grant.set", "", "", map[string]any{"principal": principal, "targetKind": targetKind, "target": target, "kind": kind, "on": on})
	if !res.OK {
		t.Fatalf("grant.set %s %s %v: %+v", kind, target, on, res)
	}
}

func (w *world) post(t *testing.T, text, opID string) {
	t.Helper()
	if res := w.owner.call("room.post", w.room, "", map[string]string{"text": text, "clientOpId": opID}); !res.OK {
		t.Fatalf("post: %+v", res)
	}
}

// attach attaches a viewer that does not hold the journal grant and reads
// through the agent state the daemon sends such a viewer after the backlog.
func attach(t *testing.T, c *client, room string) []frame {
	t.Helper()
	return append(attachOwner(t, c, room), c.until(isState("idle"))...)
}

// attachOwner attaches and reads through the response. A viewer holding
// the journal grant is sent no coarse state: it reads the native frames.
func attachOwner(t *testing.T, c *client, room string) []frame {
	t.Helper()
	frames := c.until(isRes(c.request("room.attach", room, map[string]any{"sinceSeq": 0})))
	if last := frames[len(frames)-1]; !last.OK {
		t.Fatalf("attach refused: %+v", last)
	}
	return frames
}

func TestViewerWithoutJournalGrantGetsPublicRowsAndCoarseState(t *testing.T) {
	w := newWorld(t, nil)
	guestToken := w.principal(t, "guest")
	w.grant(t, "guest", "room", w.room, "see", true)

	guest := dialToken(t, w.d, guestToken)
	watcher := dialToken(t, w.d, w.d.Token()) // an owner's second window
	assertTrace(t, "guest attach", attach(t, guest, w.room), "row:membership", "state:idle")
	attachOwner(t, watcher, w.room)

	w.post(t, "ping", canaryOpID)
	got := guest.until(isState("idle"))
	assertTrace(t, "guest turn", got, "row:post", "state:running", "row:speech", "state:idle")
	if text := decode(got[2]).Text; text != "fake reply: ping" {
		t.Errorf("speech text = %q", text)
	}
	for _, f := range got {
		raw := string(mustJSON(f))
		for _, private := range []string{canaryOpID, "clientOpId", "payloadHash", "entryId", "message_update", "agent_start"} {
			if strings.Contains(raw, private) {
				t.Errorf("guest was sent %q in %s", private, raw)
			}
		}
	}

	// The owner's window gets the same turn unreduced, on the same path.
	full := watcher.until(func(f frame) bool { return f.Op == "agent.frame" && decode(f).Type == "agent_end" })
	assertTrace(t, "owner turn", full,
		"row:post", "native:agent_start",
		"native:message_update", "native:message_update", "native:message_update", "native:message_update", "native:message_update",
		"row:speech", "native:message_update", "native:agent_end")
	if raw := string(mustJSON(full[0])); !strings.Contains(raw, canaryOpID) {
		t.Errorf("owner's post row lost its client operation id: %s", raw)
	}
	if raw := string(mustJSON(full[7])); !strings.Contains(raw, "entryId") {
		t.Errorf("owner's speech row lost its entry id: %s", raw)
	}
}

// The preview is a grant of its own. Taking it away, and taking the room
// away, both hold for the very next thing the agent says.
func TestPreviewGrantAndRevocationReachAnAttachedViewer(t *testing.T) {
	w := newWorld(t, nil)
	guest := dialToken(t, w.d, w.principal(t, "guest"))
	w.grant(t, "guest", "room", w.room, "see", true)
	w.grant(t, "guest", "agent", w.agent, "preview", true)
	attach(t, guest, w.room)

	w.post(t, "one", "op-1")
	got := guest.until(isState("idle"))
	assertTrace(t, "turn with preview", got,
		"row:post", "state:running", "preview:start", "preview:delta", "preview:delta", "row:speech", "preview:end", "state:idle")
	if text := decode(got[3]).Text + decode(got[4]).Text; text != "fake reply: one" {
		t.Errorf("preview text = %q", text)
	}

	w.grant(t, "guest", "agent", w.agent, "preview", false)
	w.post(t, "two", "op-2")
	assertTrace(t, "turn after the preview was revoked", guest.until(isState("idle")),
		"row:post", "state:running", "row:speech", "state:idle")

	w.grant(t, "guest", "room", w.room, "see", false)
	watcher := dialToken(t, w.d, w.d.Token())
	attachOwner(t, watcher, w.room)
	w.post(t, "three", "op-3")
	watcher.until(func(f frame) bool { return f.Op == "agent.frame" && decode(f).Type == "agent_end" })
	// Everything the daemon sent the guest since the revocation, up to the
	// answer to a request made after the third turn ended.
	assertTrace(t, "after the room was revoked", guest.until(isRes(guest.request("daemon.info", "", nil))), "detached")
	if res := guest.until(isRes(guest.request("room.attach", w.room, nil))); res[len(res)-1].OK {
		t.Error("a principal without the see grant attached to the room")
	}
}

type gatedEngine struct {
	entered chan struct{}
	release chan struct{}
}

func (e *gatedEngine) Name() string { return "gated" }
func (e *gatedEngine) StepWithEvents(ctx context.Context, scan *journal.ScanResult, onEvent native.EventHandler) (native.Result, error) {
	select {
	case e.entered <- struct{}{}:
	case <-ctx.Done():
		return native.Result{}, ctx.Err()
	}
	select {
	case <-e.release:
	case <-ctx.Done():
		return native.Result{}, ctx.Err()
	}
	messages, err := native.Reconstruct(scan)
	if err != nil {
		return native.Result{}, err
	}
	body, err := (&native.Engine{ModelID: "scripted"}).BuildRequest(messages)
	if err != nil {
		return native.Result{}, err
	}
	return (&native.Engine{
		Port:    &modelport.Scripted{Replies: [][]modelport.Event{modelport.TextReply("late reply: " + lastUserText(body))}},
		ModelID: "scripted",
	}).StepWithEvents(ctx, scan, onEvent)
}

func TestViewerAttachingMidRunLearnsTheAgentIsRunning(t *testing.T) {
	eng := &gatedEngine{entered: make(chan struct{}), release: make(chan struct{})}
	w := newWorld(t, eng)
	guest := dialToken(t, w.d, w.principal(t, "guest"))
	w.grant(t, "guest", "room", w.room, "see", true)
	w.post(t, "slow", "op-1")
	<-eng.entered

	frames := guest.until(isRes(guest.request("room.attach", w.room, nil)))
	frames = append(frames, guest.until(isState("running"))...)
	assertTrace(t, "attach during a run", frames, "row:membership", "row:post", "state:running")
	close(eng.release)
	assertTrace(t, "rest of the run", guest.until(isState("idle")), "row:speech", "state:idle")
}

func TestPrincipalsAreHeldToTheirGrants(t *testing.T) {
	w := newWorld(t, nil)
	guest := dialToken(t, w.d, w.principal(t, "guest"))
	refused := func(what string, res frame, want string) {
		t.Helper()
		if res.OK || !strings.Contains(res.Error, want) {
			t.Errorf("%s: got ok=%v error=%q, want an error containing %q", what, res.OK, res.Error, want)
		}
	}

	// No grant: the room does not exist for this principal.
	var rooms struct {
		Rooms []json.RawMessage `json:"rooms"`
	}
	var agents struct {
		Agents []json.RawMessage `json:"agents"`
	}
	_ = json.Unmarshal(guest.call("room.list", "", "", nil).Payload, &rooms)
	_ = json.Unmarshal(guest.call("agent.list", "", "", nil).Payload, &agents)
	if len(rooms.Rooms) != 0 || len(agents.Agents) != 0 {
		t.Errorf("without a grant: %d room(s), %d agent(s) listed", len(rooms.Rooms), len(agents.Agents))
	}
	refused("attach without see", guest.call("room.attach", w.room, "", nil), "unknown room")
	refused("post without see", guest.call("room.post", w.room, "", map[string]string{"text": "x"}), "unknown room")
	refused("room.create", guest.call("room.create", "", "", map[string]string{"title": "mine"}), "forbidden")
	refused("grant.set", guest.call("grant.set", "", "", map[string]any{"principal": "guest", "targetKind": "agent", "target": w.agent, "kind": "journal", "on": true}), "forbidden")
	refused("principal.create", guest.call("principal.create", "", "", map[string]string{"name": "second"}), "forbidden")

	w.grant(t, "guest", "room", w.room, "see", true)
	refused("post with see only", guest.call("room.post", w.room, "", map[string]string{"text": "x"}), "forbidden")

	// With the message grant the post is recorded under the guest's own
	// name, and its operation ids are its own.
	w.grant(t, "guest", "room", w.room, "message", true)
	w.post(t, "from the owner", "shared-op")
	if res := guest.call("room.post", w.room, "", map[string]string{"text": "from the guest", "clientOpId": "shared-op"}); !res.OK {
		t.Fatalf("guest post with the owner's operation id: %+v", res)
	}
	watcher := dialToken(t, w.d, w.d.Token())
	var posts []string
	for _, f := range watcher.until(isRes(watcher.request("room.attach", w.room, nil))) {
		var row struct{ Kind, Principal string }
		if json.Unmarshal(f.Payload, &row) == nil && row.Kind == "post" {
			posts = append(posts, row.Principal)
		}
	}
	if strings.Join(posts, ",") != "operator,guest" {
		t.Errorf("post rows by principal = %v, want [operator guest]", posts)
	}

	refused("taking the owner's name", w.owner.call("principal.create", "", "", map[string]string{"name": "operator"}), "not available")
	refused("a second principal named guest", w.owner.call("principal.create", "", "", map[string]string{"name": "guest"}), "already exists")
	refused("a grant for nobody", w.owner.call("grant.set", "", "", map[string]any{"principal": "nobody", "targetKind": "room", "target": w.room, "kind": "see", "on": true}), "unknown principal")
	refused("a grant of an unknown kind", w.owner.call("grant.set", "", "", map[string]any{"principal": "guest", "targetKind": "agent", "target": w.agent, "kind": "unknown-grant", "on": true}), "unknown agent grant")

	// A token nobody was given opens nothing.
	nc, err := Dial(w.d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	_ = nc.SetReadDeadline(time.Now().Add(5 * time.Second))
	stranger := &client{t: t, nc: nc, sc: bufio.NewScanner(nc)}
	if err := SendFrame(nc, frame{ID: "h", Kind: "req", Op: "hello", Token: strings.Repeat("0", 64)}); err != nil {
		t.Fatal(err)
	}
	refused("hello with an unknown token", stranger.read(), "unauthorized")
}

func TestDaemonHoldsTheSessionLeaseFromCreationUntilClose(t *testing.T) {
	home := t.TempDir()
	cfg := Config{Home: home, ID: "default", Sync: journal.SyncProcess}
	d, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	c := dialToken(t, d, d.Token())
	var created struct{ Room, Agent string }
	_ = json.Unmarshal(c.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main"}).Payload, &created)
	path := filepath.Join(home, "daemons", "default", "agents", created.Agent, "journal.jsonl")
	held := func(when string, want bool) {
		t.Helper()
		got, err := lease.IsHeld(path)
		if err != nil || got != want {
			t.Fatalf("%s: lease held = %v, %v; want %v", when, got, err, want)
		}
	}
	held("after room.create, before any turn", true)
	if holder, ok := lease.ReadHolder(path); !ok || holder.PID != os.Getpid() {
		t.Errorf("holder record = %+v, %v; want this process", holder, ok)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	held("after Close", false)

	d2, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	held("after a restart, before any turn", true)
	if err := d2.Close(); err != nil {
		t.Fatal(err)
	}
	held("after the second Close", false)
}

// A session file another process holds is not read and not written. The
// post stays in the room, the room is told why nothing ran, and the agent
// runs again once the file is free.
func TestAgentWhoseSessionFileIsInUseDoesNotRun(t *testing.T) {
	home := t.TempDir()
	eng := &countingEngine{}
	cfg := Config{Home: home, ID: "default", Sync: journal.SyncProcess, Engine: eng}
	d, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	c := dialToken(t, d, d.Token())
	var created struct{ Room, Agent string }
	_ = json.Unmarshal(c.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main"}).Payload, &created)
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "daemons", "default", "agents", created.Agent, "journal.jsonl")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	other, err := lease.Acquire(path) // stands in for a NeoPi session on the file
	if err != nil {
		t.Fatal(err)
	}
	d2, err := Start(cfg)
	if err != nil {
		t.Fatalf("a held session file stopped the daemon from starting: %v", err)
	}
	defer d2.Close()
	c2 := dialToken(t, d2, d2.Token())
	state := func() string {
		var out struct {
			Agents []map[string]string `json:"agents"`
		}
		_ = json.Unmarshal(c2.call("agent.list", "", "", nil).Payload, &out)
		if len(out.Agents) != 1 {
			t.Fatalf("agents = %+v", out.Agents)
		}
		return out.Agents[0]["state"]
	}
	if got := state(); got != "in_use" {
		t.Errorf("state at start = %q, want in_use", got)
	}

	watcher := dialToken(t, d2, d2.Token())
	watcher.until(isRes(watcher.request("room.attach", created.Room, nil)))
	if res := c2.call("room.post", created.Room, "", map[string]string{"text": "hello", "clientOpId": "op-1"}); !res.OK {
		t.Fatalf("post: %+v", res)
	}
	frames := watcher.until(func(f frame) bool { return decode(f).Kind == "notice" })
	assertTrace(t, "post to an agent whose file is in use", frames, "row:post", "row:notice")
	var notice struct {
		Payload struct{ Text string } `json:"payload"`
	}
	_ = json.Unmarshal(frames[1].Payload, &notice)
	if !strings.Contains(notice.Payload.Text, "in use") || !strings.Contains(notice.Payload.Text, "Main") {
		t.Errorf("notice = %q", notice.Payload.Text)
	}
	if eng.calls != 0 {
		t.Errorf("engine ran %d time(s) while the file was held elsewhere", eng.calls)
	}
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Error("the daemon wrote to a session file it does not hold")
	}
	if got := state(); got != "in_use" {
		t.Errorf("state after the refused turn = %q, want in_use", got)
	}

	if err := other.Release(); err != nil {
		t.Fatal(err)
	}
	if res := c2.call("room.post", created.Room, "", map[string]string{"text": "again", "clientOpId": "op-2"}); !res.OK {
		t.Fatalf("post: %+v", res)
	}
	watcher.until(func(f frame) bool { return decode(f).Kind == "speech" })
	if eng.calls != 1 {
		t.Errorf("engine ran %d time(s) after the file was freed, want 1", eng.calls)
	}
}

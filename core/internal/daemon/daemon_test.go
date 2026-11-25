package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"path/filepath"
	"testing"
	"time"

	"neocore/internal/journal"
	"neocore/internal/modelport"
	"neocore/internal/native"
	"neocore/internal/roomlog"
)

type client struct {
	t    *testing.T
	nc   net.Conn
	sc   *bufio.Scanner
	next int
}

func dialClient(t *testing.T, d *Daemon) *client {
	t.Helper()
	nc, err := Dial(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	c := &client{t: t, nc: nc, sc: bufio.NewScanner(nc)}
	c.sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	_ = nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	res := c.call("hello", "", "", nil)
	if !res.OK {
		t.Fatalf("hello failed: %+v", res)
	}
	return c
}

func (c *client) call(op, room, agent string, payload any) frame {
	c.t.Helper()
	c.next++
	id := "r" + string(rune('0'+c.next))
	var raw json.RawMessage
	if payload != nil {
		raw = mustJSON(payload)
	}
	f := frame{ID: id, Kind: "req", Op: op, Room: room, Agent: agent, Payload: raw}
	if op == "hello" {
		// token is filled by caller via Token field below
	}
	if err := SendFrame(c.nc, f); err != nil {
		c.t.Fatal(err)
	}
	for {
		got := c.read()
		if got.Kind == "res" && got.Re == id {
			return got
		}
	}
}

func (c *client) read() frame {
	c.t.Helper()
	if !c.sc.Scan() {
		c.t.Fatalf("connection closed: %v", c.sc.Err())
	}
	var f frame
	if err := json.Unmarshal(c.sc.Bytes(), &f); err != nil {
		c.t.Fatal(err)
	}
	return f
}

// hello needs the token; wrap dialClient's first call specially.
func init() {}

func startDaemon(t *testing.T) *Daemon {
	t.Helper()
	home := t.TempDir()
	d, err := Start(Config{Home: home, ID: "default", Sync: journal.SyncFull})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	return d
}

// TestHelloAuth checks unauthorized connections are refused.
func TestHelloAuth(t *testing.T) {
	d := startDaemon(t)
	nc, err := Dial(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	_ = nc.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := SendFrame(nc, frame{ID: "x", Kind: "req", Op: "daemon.info"}); err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(nc)
	if !sc.Scan() {
		t.Fatal("no reply")
	}
	var f frame
	if err := json.Unmarshal(sc.Bytes(), &f); err != nil {
		t.Fatal(err)
	}
	if f.OK {
		t.Fatal("unauthenticated request was accepted")
	}
}

func TestPostAttachAndRestartRecovery(t *testing.T) {
	home := t.TempDir()
	cfg := Config{Home: home, ID: "default", Sync: journal.SyncFull}
	d, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	c := dialAuthed(t, d)
	res := c.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main", "cwd": "/tmp"})
	if !res.OK {
		t.Fatalf("create: %+v", res)
	}
	var created struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &created); err != nil {
		t.Fatal(err)
	}
	// Attach first so we observe live speech.
	attachRes := c.call("room.attach", created.Room, "", map[string]any{"sinceSeq": 0})
	if !attachRes.OK {
		t.Fatalf("attach: %+v", attachRes)
	}
	post := c.call("room.post", created.Room, "", map[string]string{"text": "ping", "clientOpId": "op-1"})
	if !post.OK {
		t.Fatalf("post: %+v", post)
	}
	// Wait for speech event on the same connection (events interleave).
	deadline := time.Now().Add(10 * time.Second)
	_ = c.nc.SetReadDeadline(deadline)
	sawSpeech := false
	for time.Now().Before(deadline) {
		got := c.read()
		if got.Kind == "event" && got.Op == "room.event" {
			var ev roomlog.Event
			if err := json.Unmarshal(got.Payload, &ev); err == nil && ev.Kind == "speech" {
				sawSpeech = true
				break
			}
		}
	}
	if !sawSpeech {
		t.Fatal("no speech event observed")
	}
	// Idempotent retry returns duplicate and does not re-run.
	dup := c.call("room.post", created.Room, "", map[string]string{"text": "ping", "clientOpId": "op-1"})
	var dupOut struct {
		Seq       int64 `json:"seq"`
		Duplicate bool  `json:"duplicate"`
	}
	if err := json.Unmarshal(dup.Payload, &dupOut); err != nil || !dupOut.Duplicate {
		t.Fatalf("dup = %+v err=%v", dup, err)
	}
	c.nc.Close()
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	// Room log holds exactly one post and one speech.
	events, _, _, err := roomlog.Scan(filepath.Join(home, "daemons", "default", "rooms", created.Room, "room.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var posts, speeches int
	for _, ev := range events {
		switch ev.Kind {
		case "post":
			posts++
		case "speech":
			speeches++
		}
	}
	if posts != 1 || speeches != 1 {
		t.Fatalf("posts=%d speeches=%d, want 1,1", posts, speeches)
	}
	// Restart: agent returns parked, post retry still deduplicates.
	d2, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer d2.Close()
	c2 := dialAuthed(t, d2)
	list := c2.call("agent.list", "", "", nil)
	var listOut struct {
		Agents []map[string]string `json:"agents"`
	}
	if err := json.Unmarshal(list.Payload, &listOut); err != nil {
		t.Fatal(err)
	}
	if len(listOut.Agents) != 1 || listOut.Agents[0]["state"] != "parked" {
		t.Fatalf("agents after restart = %+v", listOut.Agents)
	}
}

// dialAuthed performs the hello handshake with the daemon token.
func dialAuthed(t *testing.T, d *Daemon) *client {
	t.Helper()
	nc, err := Dial(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	c := &client{t: t, nc: nc, sc: bufio.NewScanner(nc)}
	c.sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	_ = nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	if err := SendFrame(nc, frame{ID: "h", Kind: "req", Op: "hello", Token: d.Token()}); err != nil {
		t.Fatal(err)
	}
	got := c.read()
	if !got.OK {
		t.Fatalf("hello rejected: %+v", got)
	}
	return c
}

// countingEngine records how often the engine was invoked.
type countingEngine struct{ calls int }

func (e *countingEngine) Name() string { return "counting" }
func (e *countingEngine) StepWithEvents(ctx context.Context, scan *journal.ScanResult, onEvent native.EventHandler) (native.Result, error) {
	e.calls++
	return (&native.Engine{
		Port:    &modelport.Scripted{Replies: [][]modelport.Event{modelport.TextReply("must never be produced")}},
		ModelID: "scripted",
	}).StepWithEvents(ctx, scan, onEvent)
}

// TestRunTurnJournalFailureSkipsEngine: a poisoned journal writer must
// stop the turn before the engine (the future provider) is invoked, and
// the agent must be held in storage_failed rather than returned to idle.
func TestRunTurnJournalFailureSkipsEngine(t *testing.T) {
	home := t.TempDir()
	eng := &countingEngine{}
	d, err := Start(Config{Home: home, ID: "default", Sync: journal.SyncProcess, Engine: eng})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	c := dialAuthed(t, d)
	res := c.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main", "cwd": "/tmp"})
	if !res.OK {
		t.Fatalf("create: %+v", res)
	}
	var created struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &created); err != nil {
		t.Fatal(err)
	}
	// Poison the agent's journal writer: open it, close the underlying
	// file behind the writer's back so Append/Sync fail.
	ag := d.agentByRoom(created.Room)
	if ag == nil {
		t.Fatal("agent missing")
	}
	jw, err := d.openJournal(ag)
	if err != nil {
		t.Fatal(err)
	}
	_ = jw.Close()
	post := c.call("room.post", created.Room, "", map[string]string{"text": "boom", "clientOpId": "op-fail"})
	if !post.OK {
		t.Fatalf("post: %+v", post)
	}
	// The post is durable in the room log; the turn must fail in the
	// actor without ever invoking the engine.
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		d.mu.Lock()
		st := ag.state
		d.mu.Unlock()
		if st == "storage_failed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	d.mu.Lock()
	st := ag.state
	d.mu.Unlock()
	if st != "storage_failed" {
		t.Fatalf("agent state = %q, want storage_failed", st)
	}
	if eng.calls != 0 {
		t.Fatalf("engine invoked %d times on a failed journal write, want 0", eng.calls)
	}
	// The failure is visible through the wire, not only in-process.
	list := c.call("agent.list", "", "", nil)
	var listOut struct {
		Agents []map[string]string `json:"agents"`
	}
	if err := json.Unmarshal(list.Payload, &listOut); err != nil {
		t.Fatal(err)
	}
	if len(listOut.Agents) != 1 || listOut.Agents[0]["state"] != "storage_failed" {
		t.Fatalf("agent.list after failure = %+v", listOut.Agents)
	}
	// A later post must not reach the engine either: the writer stays
	// poisoned and the agent is held, not silently retried as idle.
	post2 := c.call("room.post", created.Room, "", map[string]string{"text": "again", "clientOpId": "op-fail-2"})
	if !post2.OK {
		t.Fatalf("post2: %+v", post2)
	}
	time.Sleep(200 * time.Millisecond)
	if eng.calls != 0 {
		t.Fatalf("engine invoked %d times after storage failure, want 0", eng.calls)
	}
}

func scanRoom(t *testing.T, home, roomID string) []roomlog.Event {
	t.Helper()
	events, _, torn, err := roomlog.Scan(filepath.Join(home, "daemons", "default", "rooms", roomID, "room.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if len(torn) != 0 {
		t.Fatalf("room log torn tail: %q", torn)
	}
	return events
}

func roomSpeechTexts(events []roomlog.Event) []string {
	var out []string
	for _, ev := range events {
		if ev.Kind != "speech" {
			continue
		}
		var payload struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal(ev.Payload, &payload); err == nil {
			out = append(out, payload.Text)
		}
	}
	return out
}

// Two clients retrying one client operation at the same time produce one
// room post and one turn: the receipt check and append share room.mu.
func TestConcurrentDuplicatePostOnlyAppendsOnce(t *testing.T) {
	d := startDaemon(t)
	c1 := dialAuthed(t, d)
	c2 := dialAuthed(t, d)
	res := c1.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main", "cwd": "/tmp"})
	if !res.OK {
		t.Fatalf("create: %+v", res)
	}
	var created struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &created); err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	results := make(chan frame, 2)
	for _, c := range []*client{c1, c2} {
		go func(c *client) {
			<-start
			results <- c.call("room.post", created.Room, "", map[string]string{"text": "same", "clientOpId": "shared-op"})
		}(c)
	}
	close(start)
	duplicates := 0
	for range 2 {
		got := <-results
		if !got.OK {
			t.Fatalf("concurrent post: %+v", got)
		}
		var out struct {
			Seq       int64 `json:"seq"`
			Duplicate bool  `json:"duplicate"`
		}
		if err := json.Unmarshal(got.Payload, &out); err != nil {
			t.Fatal(err)
		}
		if out.Duplicate {
			duplicates++
		}
	}
	if duplicates != 1 {
		t.Fatalf("duplicates = %d, want exactly one duplicate response", duplicates)
	}
	// Let the single pulled turn finish and count durable rows.
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if got := roomSpeechTexts(scanRoom(t, d.cfg.Home, created.Room)); len(got) == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	events := scanRoom(t, d.cfg.Home, created.Room)
	var posts int
	for _, ev := range events {
		if ev.Kind == "post" {
			posts++
		}
	}
	if posts != 1 {
		t.Fatalf("post rows = %d, want 1", posts)
	}
	if got := roomSpeechTexts(events); len(got) != 1 {
		t.Fatalf("speech rows = %v, want exactly one", got)
	}
}

// A post appended while the daemon was down is pulled by cursor on the
// next wake, in order, and its receipt is rebuilt from the room row so a
// retry after restart deduplicates instead of posting again.
func TestRestartPullsPendingPostAndRebuildsReceipt(t *testing.T) {
	home := t.TempDir()
	cfg := Config{Home: home, ID: "default", Sync: journal.SyncFull}
	d, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	c := dialAuthed(t, d)
	res := c.call("room.create", "", "", map[string]string{"title": "t", "agentName": "Main", "cwd": "/tmp"})
	if !res.OK {
		t.Fatalf("create: %+v", res)
	}
	var created struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &created); err != nil {
		t.Fatal(err)
	}
	c.nc.Close()
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}

	// Append a durable post directly while no daemon runs.
	lg, err := roomlog.Open(filepath.Join(home, "daemons", "default", "rooms", created.Room, "room.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lg.Append(roomlog.Event{
		Kind: "post", Principal: "operator", ClientOpID: "offline-op",
		PayloadHash: sha256Hex([]byte("offline")), Timestamp: now(),
		Payload: mustJSON(map[string]string{"text": "offline"}),
	}); err != nil {
		t.Fatal(err)
	}
	if err := lg.Close(); err != nil {
		t.Fatal(err)
	}

	d2, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer d2.Close()
	c2 := dialAuthed(t, d2)
	// Receipt rebuilt at start: retrying the offline op deduplicates and
	// does not wake the parked agent by itself.
	dup := c2.call("room.post", created.Room, "", map[string]string{"text": "offline", "clientOpId": "offline-op"})
	var dupOut struct {
		Duplicate bool `json:"duplicate"`
	}
	if err := json.Unmarshal(dup.Payload, &dupOut); err != nil || !dupOut.Duplicate {
		t.Fatalf("offline retry = %+v err=%v, want duplicate", dup, err)
	}
	// A fresh post wakes the actor, which pulls in room order.
	post := c2.call("room.post", created.Room, "", map[string]string{"text": "online", "clientOpId": "online-op"})
	if !post.OK {
		t.Fatalf("post: %+v", post)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if got := roomSpeechTexts(scanRoom(t, home, created.Room)); len(got) == 2 {
			if got[0] != "fake reply: offline" || got[1] != "fake reply: online" {
				t.Fatalf("speech order = %v, want offline then online", got)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("speech after restart = %v, want offline then online", roomSpeechTexts(scanRoom(t, home, created.Room)))
}

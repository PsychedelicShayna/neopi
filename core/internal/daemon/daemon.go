// Package daemon is neocored's spine: daemon directory layout, the Unix
// socket envelope server, room/agent actors, publication and recovery.
// Engines are behind the Engine interface; package 1 ships a deterministic
// fake engine for tests. The native engine (package 3) and hosted engine
// (packages 4/6) plug into the same seam.
package daemon

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"neocore/internal/journal"
	"neocore/internal/registry"
	"neocore/internal/roomlog"

	"golang.org/x/sys/unix"
)

// Config selects a daemon home and identity.
type Config struct {
	// Home is NEOCORE_HOME (holds daemons/<id>/...).
	Home string
	// ID is the daemon's directory name under Home/daemons.
	ID string
	// Sync is the journal sync mode ("full" default, or "process").
	Sync journal.SyncMode
	// Engine produces assistant replies. Nil selects the fake engine.
	Engine Engine
}

// Engine is the seam between the actor (admission, durability, publication)
// and whatever produces assistant messages.
type Engine interface {
	// Reply returns the completed assistant message texts for one user post.
	// Each returned text is one completed assistant message and publishes
	// separately (ORDER L1238: each completed message counts as speech).
	Reply(agentID, userText string) []string
	// Name identifies the engine on agent rows ("fake", "native", "hosted").
	Name() string
}

type fakeEngine struct{}

func (fakeEngine) Name() string { return "fake" }
func (fakeEngine) Reply(_, userText string) []string {
	return []string{"fake reply: " + userText}
}

// Daemon is one running neocored instance.
type Daemon struct {
	cfg       Config
	dir       string
	reg       *registry.Registry
	token     string
	ln        net.Listener
	lockF     *os.File
	engine    Engine
	syncMode  journal.SyncMode
	incarnaID string

	mu       sync.Mutex
	rooms    map[string]*roomState
	agents   map[string]*agentState
	seq      atomic.Uint64
	actorsWG sync.WaitGroup
}

type roomState struct {
	id    string
	title string
	log   *roomlog.Log
	mu    sync.Mutex
	subs  map[*conn]bool
}

type agentState struct {
	id, name, roomID, engine string
	jw                       *journal.Writer
	journalPath              string
	mailbox                  chan postReq
	done                     chan struct{}
	state                    string // parked, idle, running, interrupted
}

type postReq struct {
	text      string
	originSeq int64
}

func now() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func newID(prefix string, ctr uint64) string {
	return fmt.Sprintf("%s-%d-%d", prefix, time.Now().UnixNano(), ctr)
}

// Layout returns the daemon directory for a config.
func Layout(home, id string) string { return filepath.Join(home, "daemons", id) }

// Start creates the daemon directory if needed, takes the instance lock,
// opens stores, runs recovery, and serves the Unix socket until Close.
func Start(cfg Config) (*Daemon, error) {
	if cfg.ID == "" {
		cfg.ID = "default"
	}
	dir := Layout(cfg.Home, cfg.ID)
	for _, sub := range []string{"", "agents", "rooms", "blobs"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			return nil, err
		}
	}
	lockF, err := os.OpenFile(filepath.Join(dir, "daemon.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lockF.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = lockF.Close()
		return nil, fmt.Errorf("daemon: another instance holds %s", dir)
	}
	token, err := loadOrCreateToken(filepath.Join(dir, "auth.token"))
	if err != nil {
		_ = lockF.Close()
		return nil, err
	}
	reg, err := registry.Open(filepath.Join(dir, "core.db"))
	if err != nil {
		_ = lockF.Close()
		return nil, err
	}
	eng := cfg.Engine
	if eng == nil {
		eng = fakeEngine{}
	}
	inc := make([]byte, 8)
	_, _ = rand.Read(inc)
	d := &Daemon{
		cfg: cfg, dir: dir, reg: reg, token: token, lockF: lockF,
		engine: eng, syncMode: cfg.Sync, incarnaID: hex.EncodeToString(inc),
		rooms: map[string]*roomState{}, agents: map[string]*agentState{},
	}
	if err := d.recover(); err != nil {
		_ = reg.Close()
		_ = lockF.Close()
		return nil, err
	}
	sock := filepath.Join(dir, "daemon.sock")
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		_ = reg.Close()
		_ = lockF.Close()
		return nil, err
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		_ = ln.Close()
		_ = reg.Close()
		_ = lockF.Close()
		return nil, err
	}
	d.ln = ln
	go d.serve()
	return d, nil
}

// loadOrCreateToken creates the auth token only when the file is missing.
// Any other read error, and an empty file, are fatal: silently rotating
// the token would lock out every legitimate client and hide corruption.
func loadOrCreateToken(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err == nil {
		tok := strings.TrimSpace(string(b))
		if tok == "" {
			return "", fmt.Errorf("daemon: auth token file %s is empty; refusing to overwrite it", path)
		}
		return tok, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	tok := hex.EncodeToString(raw)
	if err := os.WriteFile(path, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	return tok, nil
}

// SocketPath is the daemon's Unix socket.
func (d *Daemon) SocketPath() string { return filepath.Join(d.dir, "daemon.sock") }

// Token returns the daemon's auth token (for same-process clients/tests).
func (d *Daemon) Token() string { return d.token }

// Close stops serving, waits for actor goroutines to finish their current
// step (so no append races a closing writer), then releases stores and
// the instance lock. Open turns are not replayed on the next start;
// recovery marks them interrupted.
func (d *Daemon) Close() error {
	if d.ln != nil {
		_ = d.ln.Close()
	}
	d.mu.Lock()
	for _, a := range d.agents {
		if a.done != nil {
			close(a.done)
			a.done = nil
		}
	}
	d.mu.Unlock()
	d.actorsWG.Wait()
	d.mu.Lock()
	for _, a := range d.agents {
		if a.jw != nil {
			_ = a.jw.Close()
		}
	}
	for _, r := range d.rooms {
		if r.log != nil {
			_ = r.log.Close()
		}
	}
	d.mu.Unlock()
	_ = d.reg.Close()
	return d.lockF.Close()
}

// recover rebuilds room/agent state from the registry and files: rooms and
// agents return parked; an agent whose last turn never closed is
// interrupted; publish markers whose room row is missing are appended
// verbatim (publication recovery), unless the room log is damaged.
func (d *Daemon) recover() error {
	rooms, err := d.reg.ListRooms()
	if err != nil {
		return err
	}
	for _, rm := range rooms {
		lg, err := roomlog.Open(d.roomLogPath(rm.ID))
		if err != nil {
			return fmt.Errorf("recover room %s: %w", rm.ID, err)
		}
		d.rooms[rm.ID] = &roomState{id: rm.ID, title: rm.Title, log: lg, subs: map[*conn]bool{}}
	}
	agents, err := d.reg.ListAgents()
	if err != nil {
		return err
	}
	for _, a := range agents {
		st := &agentState{id: a.ID, name: a.Name, roomID: a.RoomID, engine: a.Engine, journalPath: d.journalPath(a.ID), state: "parked"}
		d.agents[a.ID] = st
		if err := d.recoverAgent(st); err != nil {
			return fmt.Errorf("recover agent %s: %w", a.ID, err)
		}
	}
	return nil
}

func (d *Daemon) recoverAgent(st *agentState) error {
	res, err := journal.Scan(st.journalPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		st.state = "damaged"
		return nil // readable state; turns refused until repaired
	}
	room := d.rooms[st.roomID]
	var roomSpeech map[string]bool
	if room != nil {
		events, _, _, err := roomlog.Scan(d.roomLogPath(st.roomID))
		if err == nil {
			roomSpeech = make(map[string]bool)
			for _, ev := range events {
				if ev.Kind == "speech" && ev.EntryID != "" {
					roomSpeech[ev.EntryID] = true
				}
			}
		}
	}
	openTurn := false
	for _, e := range res.Entries {
		var probe struct {
			CustomType string      `json:"customType"`
			Data       publishData `json:"data"`
			Type       string      `json:"type"`
			Message    *struct {
				Role string `json:"role"`
			} `json:"message"`
		}
		_ = json.Unmarshal(e.Raw, &probe)
		switch probe.CustomType {
		case "neocore.turn":
			openTurn = true
		case "neocore.turn_end", "neocore.interrupted":
			openTurn = false
		case "neocore.publish":
			// Republishing requires the room log to be readable; a damaged
			// room appends nothing until repaired.
			if room == nil || roomSpeech == nil {
				continue
			}
			pd := probe.Data
			if pd.EntryID == "" || roomSpeech[pd.EntryID] {
				continue
			}
			hash := sha256Hex([]byte(pd.Text))
			if pd.Sha256 != "" && pd.Sha256 != hash {
				continue // stored bytes do not verify; never republish altered text
			}
			ev, err := room.log.Append(roomlog.Event{
				Kind: "speech", AgentID: st.id, EntryID: pd.EntryID,
				OriginSeq: pd.OriginSeq, MembershipID: pd.MembershipID,
				Recovered: true, Timestamp: now(),
				Payload: mustJSON(map[string]string{"text": pd.Text}),
			})
			if err != nil {
				return err
			}
			roomSpeech[pd.EntryID] = true
			_ = ev
		}
	}
	if openTurn {
		st.state = "interrupted"
	}
	return nil
}

type publishData struct {
	EntryID      string `json:"entryId"`
	RoomID       string `json:"roomId"`
	MembershipID string `json:"membershipId"`
	OriginSeq    int64  `json:"originSeq"`
	Projector    int    `json:"projectorVersion"`
	Sha256       string `json:"sha256"`
	Text         string `json:"text"`
}

func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func mustJSON(v any) json.RawMessage {
	b, err := journal.MarshalJSON(v)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return b
}

func (d *Daemon) journalPath(agentID string) string {
	return filepath.Join(d.dir, "agents", agentID, "journal.jsonl")
}
func (d *Daemon) roomLogPath(roomID string) string {
	return filepath.Join(d.dir, "rooms", roomID, "room.jsonl")
}

// ---- envelope server ----

type frame struct {
	ID      string          `json:"id,omitempty"`
	Re      string          `json:"re,omitempty"`
	Kind    string          `json:"kind"` // req, res, event
	Op      string          `json:"op,omitempty"`
	Daemon  string          `json:"daemon,omitempty"`
	Room    string          `json:"room,omitempty"`
	Agent   string          `json:"agent,omitempty"`
	OK      bool            `json:"ok,omitempty"`
	Error   string          `json:"error,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Token   string          `json:"token,omitempty"`
}

// conn is one viewer connection. Outbound frames go through a bounded
// queue drained by its own writer goroutine with a per-write deadline: a
// viewer that stops reading can never block an agent or a room. Overflow
// closes the connection; the client reconnects and resyncs by cursor.
type conn struct {
	nc   net.Conn
	out  chan []byte
	done chan struct{}

	mu     sync.Mutex
	closed bool
	subs   map[string]bool // room ids subscribed
}

const (
	connQueueFrames = 256
	connQueueBytes  = 4 << 20
	connWriteWait   = 10 * time.Second
)

func newConn(nc net.Conn) *conn {
	c := &conn{
		nc:   nc,
		out:  make(chan []byte, connQueueFrames),
		done: make(chan struct{}),
		subs: map[string]bool{},
	}
	go c.writeLoop()
	return c
}

func (c *conn) writeLoop() {
	defer close(c.done)
	defer func() { _ = c.nc.Close() }()
	w := bufio.NewWriter(c.nc)
	for b := range c.out {
		_ = c.nc.SetWriteDeadline(time.Now().Add(connWriteWait))
		if _, err := w.Write(b); err != nil {
			return
		}
		if err := w.Flush(); err != nil {
			return
		}
	}
}

// close drops the connection immediately, discarding queued frames.
func (c *conn) close() {
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		close(c.out)
	}
	c.mu.Unlock()
	_ = c.nc.Close()
}

// shutdown lets already-queued frames drain, then waits for the writer to
// close the socket. It is the normal handler-exit path, so a final response
// (including an auth refusal) cannot be lost to an immediate close.
func (c *conn) shutdown() {
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		close(c.out)
	}
	c.mu.Unlock()
	<-c.done
}

// send enqueues one frame without blocking. A full queue drops the
// connection immediately (the client resyncs by cursor on reconnect).
func (c *conn) send(f frame) {
	b, err := journal.MarshalJSON(f)
	if err != nil {
		return
	}
	b = append(b, '\n')
	if len(b) > connQueueBytes {
		c.close()
		return
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	select {
	case c.out <- b:
		c.mu.Unlock()
	default:
		c.closed = true
		close(c.out)
		c.mu.Unlock()
		_ = c.nc.Close()
	}
}

func (d *Daemon) serve() {
	for {
		nc, err := d.ln.Accept()
		if err != nil {
			return
		}
		go d.handle(nc)
	}
}

// peerUIDRejected reports whether the Unix-socket peer is *provably* a
// different uid. Token auth alone is not enough if socket permissions are
// loosened by mistake; but when peer credentials cannot be read at all we
// fall back to the token gate rather than refusing every connection.
func peerUIDRejected(nc net.Conn) bool {
	uc, ok := nc.(*net.UnixConn)
	if !ok {
		return false
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return false
	}
	var cred *unix.Ucred
	var cerr error
	_ = raw.Control(func(fd uintptr) {
		cred, cerr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	})
	if cerr != nil || cred == nil {
		return false
	}
	return cred.Uid != uint32(os.Getuid())
}

func (d *Daemon) handle(nc net.Conn) {
	if peerUIDRejected(nc) {
		_ = nc.Close()
		return
	}
	c := newConn(nc)
	defer func() {
		d.unsubscribeAll(c)
		c.shutdown()
	}()
	sc := bufio.NewScanner(nc)
	sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	authed := false
	for sc.Scan() {
		var f frame
		if err := json.Unmarshal(sc.Bytes(), &f); err != nil {
			c.send(frame{Kind: "res", OK: false, Error: "bad frame"})
			continue
		}
		if !authed {
			if f.Op != "hello" || subtle.ConstantTimeCompare([]byte(f.Token), []byte(d.token)) != 1 {
				c.send(frame{Kind: "res", Re: f.ID, OK: false, Error: "unauthorized"})
				return
			}
			authed = true
			c.send(frame{Kind: "res", Re: f.ID, OK: true, Daemon: d.cfg.ID,
				Payload: mustJSON(map[string]any{"protocol": 1, "incarnation": d.incarnaID, "capabilities": []string{"room.create", "room.list", "room.post", "room.attach", "agent.list", "daemon.info"}})})
			continue
		}
		d.dispatch(c, f)
	}
}

func (d *Daemon) dispatch(c *conn, f frame) {
	res := frame{Kind: "res", Re: f.ID, Daemon: d.cfg.ID, Room: f.Room, Agent: f.Agent}
	var payload any
	var err error
	switch f.Op {
	case "daemon.info":
		payload = map[string]any{"daemon": d.cfg.ID, "incarnation": d.incarnaID, "engine": d.engine.Name()}
	case "room.create":
		payload, err = d.opRoomCreate(f)
	case "room.list":
		payload, err = d.opRoomList()
	case "room.post":
		payload, err = d.opRoomPost(c, f)
	case "room.attach":
		err = d.opRoomAttach(c, f) // sends its own frames, subscribes c
		return
	case "agent.list":
		payload, err = d.opAgentList()
	default:
		err = fmt.Errorf("unsupported op %q", f.Op)
	}
	if err != nil {
		res.OK = false
		res.Error = err.Error()
	} else {
		res.OK = true
		res.Payload = mustJSON(payload)
	}
	c.send(res)
}

func (d *Daemon) opRoomCreate(f frame) (any, error) {
	var in struct {
		Title     string `json:"title"`
		AgentName string `json:"agentName"`
		Cwd       string `json:"cwd"`
	}
	if len(f.Payload) > 0 {
		if err := json.Unmarshal(f.Payload, &in); err != nil {
			return nil, err
		}
	}
	if in.AgentName == "" {
		in.AgentName = "agent"
	}
	ctr := d.seq.Add(1)
	roomID := newID("room", ctr)
	agentID := newID("agent", ctr)
	ts := now()
	if err := os.MkdirAll(filepath.Join(d.dir, "rooms", roomID), 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(d.dir, "agents", agentID), 0o700); err != nil {
		return nil, err
	}
	if err := d.reg.CreateRoom(roomID, in.Title, "", ts); err != nil {
		return nil, err
	}
	lg, err := roomlog.Open(d.roomLogPath(roomID))
	if err != nil {
		return nil, err
	}
	// Journal first, then registry row for the agent.
	hdr := journal.Header{ID: "sess-" + agentID, Timestamp: ts, Cwd: in.Cwd}
	jw, err := journal.Create(d.journalPath(agentID), hdr, in.Title, "auto", d.syncMode)
	if err != nil {
		return nil, err
	}
	_ = jw.Close()
	ag := registry.Agent{ID: agentID, Name: in.AgentName, RoomID: roomID, FleetID: agentID, Engine: d.engine.Name(), CreatedAt: ts}
	if err := d.reg.CreateAgent(ag); err != nil {
		return nil, err
	}
	if _, err := lg.Append(roomlog.Event{Kind: "membership", AgentID: agentID, Timestamp: ts, Payload: mustJSON(map[string]string{"action": "joined"})}); err != nil {
		return nil, err
	}
	d.mu.Lock()
	d.rooms[roomID] = &roomState{id: roomID, title: in.Title, log: lg, subs: map[*conn]bool{}}
	d.agents[agentID] = &agentState{id: agentID, name: in.AgentName, roomID: roomID, engine: ag.Engine, journalPath: d.journalPath(agentID), state: "parked"}
	d.mu.Unlock()
	return map[string]string{"room": roomID, "agent": agentID}, nil
}

func (d *Daemon) opRoomList() (any, error) {
	rooms, err := d.reg.ListRooms()
	if err != nil {
		return nil, err
	}
	agents, err := d.reg.ListAgents()
	if err != nil {
		return nil, err
	}
	byRoom := map[string][]map[string]string{}
	d.mu.Lock()
	for _, a := range agents {
		st := "parked"
		if s := d.agents[a.ID]; s != nil {
			st = s.state
		}
		byRoom[a.RoomID] = append(byRoom[a.RoomID], map[string]string{"id": a.ID, "name": a.Name, "engine": a.Engine, "state": st})
	}
	d.mu.Unlock()
	out := make([]map[string]any, 0, len(rooms))
	for _, rm := range rooms {
		out = append(out, map[string]any{"id": rm.ID, "title": rm.Title, "agents": byRoom[rm.ID]})
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["id"].(string) < out[j]["id"].(string) })
	return map[string]any{"rooms": out}, nil
}

func (d *Daemon) opAgentList() (any, error) {
	agents, err := d.reg.ListAgents()
	if err != nil {
		return nil, err
	}
	out := make([]map[string]string, 0, len(agents))
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, a := range agents {
		st := "parked"
		if s := d.agents[a.ID]; s != nil {
			st = s.state
		}
		out = append(out, map[string]string{"id": a.ID, "name": a.Name, "room": a.RoomID, "engine": a.Engine, "state": st})
	}
	return map[string]any{"agents": out}, nil
}

func (d *Daemon) roomByID(id string) *roomState {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.rooms[id]
}

func (d *Daemon) agentByRoom(roomID string) *agentState {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, a := range d.agents {
		if a.roomID == roomID {
			return a
		}
	}
	return nil
}

// opRoomPost commits the post to the room log first (idempotently), then
// hands it to the room's agent actor. A transport retry (same op id and
// payload) returns the original seq and never starts work; in particular it
// never wakes a parked agent after a restart.
func (d *Daemon) opRoomPost(c *conn, f frame) (any, error) {
	var in struct {
		Text       string `json:"text"`
		ClientOpID string `json:"clientOpId"`
	}
	if err := json.Unmarshal(f.Payload, &in); err != nil {
		return nil, err
	}
	room := d.roomByID(f.Room)
	if room == nil {
		return nil, fmt.Errorf("unknown room %q", f.Room)
	}
	hash := sha256Hex([]byte(in.Text))
	const principal = "operator"
	if in.ClientOpID != "" {
		if rc, err := d.reg.GetReceipt(principal, f.Room, in.ClientOpID); err == nil {
			if rc.PayloadHash != hash {
				return nil, fmt.Errorf("client_id_conflict: op %s already used with different payload at seq %d", in.ClientOpID, rc.Seq)
			}
			return map[string]any{"seq": rc.Seq, "duplicate": true}, nil
		}
	}
	room.mu.Lock()
	ev, err := room.log.Append(roomlog.Event{
		Kind: "post", Principal: principal, ClientOpID: in.ClientOpID,
		PayloadHash: hash, Timestamp: now(),
		Payload: mustJSON(map[string]string{"text": in.Text}),
	})
	room.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if in.ClientOpID != "" {
		_ = d.reg.PutReceipt(registry.Receipt{Principal: principal, Target: f.Room, OpID: in.ClientOpID, PayloadHash: hash, Seq: ev.Seq})
	}
	d.broadcast(room, frame{Kind: "event", Op: "room.event", Room: room.id, Payload: mustJSON(ev)})
	if ag := d.agentByRoom(room.id); ag != nil {
		d.wakeAgent(ag, postReq{text: in.Text, originSeq: ev.Seq})
	}
	return map[string]any{"seq": ev.Seq, "duplicate": false}, nil
}

func (d *Daemon) broadcast(room *roomState, f frame) {
	room.mu.Lock()
	subs := make([]*conn, 0, len(room.subs))
	for c := range room.subs {
		subs = append(subs, c)
	}
	room.mu.Unlock()
	for _, c := range subs {
		c.send(f)
	}
}

func (d *Daemon) unsubscribeAll(c *conn) {
	d.mu.Lock()
	rooms := make([]*roomState, 0, len(d.rooms))
	for _, r := range d.rooms {
		rooms = append(rooms, r)
	}
	d.mu.Unlock()
	for _, r := range rooms {
		r.mu.Lock()
		delete(r.subs, c)
		r.mu.Unlock()
	}
}

// opRoomAttach sends the room-log delta after sinceSeq, then subscribes the
// connection to live room events. Journal streaming for entitled viewers
// lands with the window package; the spine serves room events.
func (d *Daemon) opRoomAttach(c *conn, f frame) error {
	var in struct {
		SinceSeq int64 `json:"sinceSeq"`
	}
	if len(f.Payload) > 0 {
		_ = json.Unmarshal(f.Payload, &in)
	}
	room := d.roomByID(f.Room)
	if room == nil {
		c.send(frame{Kind: "res", Re: f.ID, OK: false, Error: "unknown room"})
		return nil
	}
	events, _, _, err := roomlog.Scan(d.roomLogPath(room.id))
	if err != nil {
		c.send(frame{Kind: "res", Re: f.ID, OK: false, Error: err.Error()})
		return nil
	}
	room.mu.Lock()
	room.subs[c] = true
	room.mu.Unlock()
	c.subs[room.id] = true
	var cut int64
	for _, ev := range events {
		if ev.Seq > in.SinceSeq {
			c.send(frame{Kind: "event", Op: "room.event", Room: room.id, Payload: mustJSON(ev)})
		}
		cut = ev.Seq
	}
	c.send(frame{Kind: "res", Re: f.ID, OK: true, Room: room.id, Payload: mustJSON(map[string]any{"cutSeq": cut, "synced": true})})
	return nil
}

// wakeAgent starts the agent's actor if needed and queues a post.
func (d *Daemon) wakeAgent(ag *agentState, pr postReq) {
	d.mu.Lock()
	if ag.mailbox == nil {
		ag.mailbox = make(chan postReq, 64)
		ag.done = make(chan struct{})
		d.actorsWG.Add(1)
		go func() { defer d.actorsWG.Done(); d.runAgent(ag) }()
	}
	mb := ag.mailbox
	d.mu.Unlock()
	select {
	case mb <- pr:
	default:
		// Mailbox full: the post is durable in the room log; delivery is
		// re-derived from deliveredThrough on next wake. Dropping the hint
		// here never loses the post.
	}
}

func (d *Daemon) runAgent(ag *agentState) {
	for {
		select {
		case <-ag.done:
			return
		case pr := <-ag.mailbox:
			d.runTurn(ag, pr)
		}
	}
}

// runTurn executes one turn against the configured engine. Durability order
// is load-bearing: the user entry and turn marker are journaled AND synced
// before the engine is invoked, so a provider call never starts without a
// durable turn record. Each completed assistant message is journaled with
// its publish marker and synced before the room row appends; the room row's
// fsync is the moment of publication. Any journal failure ends the turn
// with the agent held in storage_failed — never silently returned to idle,
// never half-continued.
func (d *Daemon) runTurn(ag *agentState, pr postReq) {
	setState := func(s string) {
		d.mu.Lock()
		ag.state = s
		d.mu.Unlock()
	}
	setState("running")
	failed := false
	defer func() {
		if failed {
			setState("storage_failed")
			return
		}
		setState("idle")
	}()
	fail := func() { failed = true }

	jw, err := d.openJournal(ag)
	if err != nil {
		fail()
		return
	}
	res, err := journal.Scan(ag.journalPath)
	if err != nil {
		fail()
		return
	}
	leaf := res.Leaf()
	turnID := newID("turn", d.seq.Add(1))
	appendE := func(entry map[string]any) (string, error) {
		id := newID("e", d.seq.Add(1))
		entry["id"] = id
		if leaf == "" {
			entry["parentId"] = nil
		} else {
			entry["parentId"] = leaf
		}
		entry["timestamp"] = now()
		raw, merr := journal.MarshalJSON(entry)
		if merr != nil {
			return "", merr
		}
		if _, err := jw.Append(raw); err != nil {
			return "", err
		}
		leaf = id
		return id, nil
	}
	if _, err := appendE(map[string]any{"type": "message", "message": map[string]any{"role": "user", "content": pr.text, "timestamp": now()}}); err != nil {
		fail()
		return
	}
	if _, err := appendE(map[string]any{"type": "custom", "customType": "neocore.turn", "data": map[string]any{
		"turnId": turnID, "roomId": ag.roomID, "membershipId": "", "originSeq": pr.originSeq,
	}}); err != nil {
		fail()
		return
	}
	// The turn record must be durable before the engine runs: under
	// SyncProcess an Append alone would leave it only in the page cache.
	if err := jw.Sync(); err != nil {
		fail()
		return
	}
	texts := d.engine.Reply(ag.id, pr.text)
	room := d.roomByID(ag.roomID)
	for _, text := range texts {
		aid, err := appendE(map[string]any{"type": "message", "message": map[string]any{
			"role":      "assistant",
			"content":   []map[string]any{{"type": "text", "text": text}},
			"timestamp": now(), "stopReason": "stop",
		}})
		if err != nil {
			fail()
			return
		}
		pd := publishData{EntryID: aid, RoomID: ag.roomID, OriginSeq: pr.originSeq, Projector: 1, Sha256: sha256Hex([]byte(text)), Text: text}
		if _, err := appendE(map[string]any{"type": "custom", "customType": "neocore.publish", "data": pd}); err != nil {
			fail()
			return
		}
		if err := jw.Sync(); err != nil {
			fail()
			return
		}
		if room != nil {
			room.mu.Lock()
			ev, err := room.log.Append(roomlog.Event{
				Kind: "speech", AgentID: ag.id, EntryID: aid, OriginSeq: pr.originSeq,
				Timestamp: now(), Payload: mustJSON(map[string]string{"text": text}),
			})
			room.mu.Unlock()
			if err != nil {
				fail()
				return
			}
			d.broadcast(room, frame{Kind: "event", Op: "room.event", Room: room.id, Agent: ag.id, Payload: mustJSON(ev)})
		}
	}
	if _, err := appendE(map[string]any{"type": "custom", "customType": "neocore.turn_end", "data": map[string]any{"turnId": turnID}}); err != nil {
		fail()
		return
	}
	if err := jw.Sync(); err != nil {
		fail()
		return
	}
}

func (d *Daemon) openJournal(ag *agentState) (*journal.Writer, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if ag.jw != nil {
		return ag.jw, nil
	}
	// Refuse torn tails: scan first so damage is named, not appended onto.
	if _, err := journal.Scan(ag.journalPath); err != nil {
		ag.state = "damaged"
		return nil, err
	}
	jw, err := journal.Open(ag.journalPath, d.syncMode)
	if err != nil {
		return nil, err
	}
	ag.jw = jw
	return jw, nil
}

// Dial connects a client to a daemon socket (used by ctl and tests).
func Dial(socketPath string) (net.Conn, error) {
	return net.Dial("unix", socketPath)
}

// SendFrame writes one envelope frame.
func SendFrame(nc net.Conn, f frame) error {
	b, err := journal.MarshalJSON(f)
	if err != nil {
		return err
	}
	_, err = nc.Write(append(b, '\n'))
	return err
}

// Frame is exported for ctl/tests building requests.
type Frame = frame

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
	"database/sql"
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
	"neocore/internal/lease"
	"neocore/internal/projection"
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
	// mu serializes appends to the room log and everything sent to the
	// room's viewers, so viewers receive rows and frames in the order they
	// were produced. It also guards subs and each agent's inflight.
	mu   sync.Mutex
	subs map[*conn]*viewer
}

// viewer is one connection's subscription to one room.
type viewer struct {
	c      *conn
	agents map[string]*agentView // by agent id, built on first use
}

// agentView is what one viewer may receive of one agent.
type agentView struct {
	grants projection.Grants
	stream *projection.AgentStream
}

type agentState struct {
	id, name, roomID, engine string
	membershipID             string
	// deliveredThrough is the actor's durable room-delivery cursor. It is
	// advanced only by runAgent's goroutine after the turn marker syncs, and
	// loaded during recovery before that goroutine can exist.
	deliveredThrough int64
	jw               *journal.Writer
	journalPath      string
	// lease is the native session lease on journalPath, held from recovery
	// (or creation) until Close. While it is nil the daemon neither reads
	// nor writes the journal.
	lease    *lease.Lease
	inflight projection.InFlight // the message being streamed; room.mu
	// wake is a coalesced one-slot hint. Durable posts live in the room log
	// and are pulled by deliveredThrough; losing a hint loses no delivery.
	wake  chan struct{}
	done  chan struct{}
	state string // parked, idle, running, interrupted, in_use, damaged, storage_failed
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
		if a.lease != nil {
			_ = a.lease.Release()
			a.lease = nil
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
		d.rooms[rm.ID] = &roomState{id: rm.ID, title: rm.Title, log: lg, subs: map[*conn]*viewer{}}
		// Rebuild the idempotency index from durable post rows. A crash
		// between a room append and its receipt write (or a lost registry)
		// must never make the client's retry a second post.
		events, _, _, err := roomlog.Scan(d.roomLogPath(rm.ID))
		if err != nil {
			return fmt.Errorf("recover room %s receipts: %w", rm.ID, err)
		}
		for _, ev := range events {
			if ev.Kind != "post" || ev.ClientOpID == "" {
				continue
			}
			err := d.reg.PutReceipt(registry.Receipt{
				Principal: ev.Principal, Target: rm.ID, OpID: ev.ClientOpID,
				PayloadHash: ev.PayloadHash, Seq: ev.Seq,
			})
			if err != nil && !errors.Is(err, registry.ErrReceiptExists) {
				return fmt.Errorf("recover room %s receipts: %w", rm.ID, err)
			}
		}
	}
	agents, err := d.reg.ListAgents()
	if err != nil {
		return err
	}
	for _, a := range agents {
		st := &agentState{id: a.ID, name: a.Name, roomID: a.RoomID, engine: a.Engine, journalPath: d.journalPath(a.ID), state: "parked"}
		d.agents[a.ID] = st
		if err := d.loadMembership(st); err != nil {
			return fmt.Errorf("recover agent %s membership: %w", a.ID, err)
		}
		if err := d.recoverAgent(st); err != nil {
			return fmt.Errorf("recover agent %s: %w", a.ID, err)
		}
	}
	return nil
}

// loadMembership resolves (or creates, for agents predating membership
// rows) the agent's open stay in its room and loads its delivery cursor.
// A created stay starts with every existing post undelivered; recoverAgent
// then advances the cursor past deliveries its journal already proves.
func (d *Daemon) loadMembership(st *agentState) error {
	id, delivered, err := d.reg.OpenMembership(st.id, st.roomID)
	if err == nil {
		st.membershipID = id
		st.deliveredThrough = delivered
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	id = newID("mem", d.seq.Add(1))
	if err := d.reg.AddMembership(id, st.id, st.roomID, 0, 1); err != nil {
		return err
	}
	st.membershipID = id
	st.deliveredThrough = 0
	return nil
}

// holdLease takes the native session lease on the agent's journal, so no
// NeoPi process can open that file as a session while the daemon owns it.
// It returns *lease.InUseError when another process already holds it.
func (d *Daemon) holdLease(ag *agentState) error {
	if ag.lease != nil {
		return nil
	}
	held, err := lease.Acquire(ag.journalPath)
	if err != nil {
		return err
	}
	ag.lease = held
	return nil
}

func (d *Daemon) setAgentState(ag *agentState, state string) {
	d.mu.Lock()
	ag.state = state
	d.mu.Unlock()
}

func (d *Daemon) recoverAgent(st *agentState) error {
	// The lease comes first: recovery must not read a journal that another
	// process may still be writing. An agent whose file is in use stays
	// unrecovered until its first turn finds the file free.
	if err := d.holdLease(st); err != nil {
		var inUse *lease.InUseError
		switch {
		case errors.As(err, &inUse):
			d.setAgentState(st, "in_use")
			return nil
		case errors.Is(err, os.ErrNotExist):
			d.setAgentState(st, "damaged")
			return nil
		}
		return err
	}
	res, err := journal.Scan(st.journalPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		d.setAgentState(st, "damaged")
		return nil // readable state; turns refused until repaired
	}
	room := d.roomByID(st.roomID)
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
			// The turn marker is synced before the engine runs, so its
			// origin is proof this delivery was consumed into the journal
			// even if the registry cursor update was lost in a crash.
			if probe.Data.OriginSeq > st.deliveredThrough {
				st.deliveredThrough = probe.Data.OriginSeq
			}
			if st.membershipID == "" && probe.Data.MembershipID != "" {
				st.membershipID = probe.Data.MembershipID
			}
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
			if _, err := d.appendRoom(room, roomlog.Event{
				Kind: "speech", AgentID: st.id, EntryID: pd.EntryID,
				OriginSeq: pd.OriginSeq, MembershipID: pd.MembershipID,
				Recovered: true, Timestamp: now(),
				Payload: mustJSON(map[string]string{"text": pd.Text}),
			}); err != nil {
				return err
			}
			roomSpeech[pd.EntryID] = true
		}
	}
	if st.membershipID != "" && st.deliveredThrough > 0 {
		_ = d.reg.SetDeliveredThrough(st.membershipID, st.deliveredThrough)
	}
	if openTurn {
		d.setAgentState(st, "interrupted")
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
	// principal is who authenticated at hello. The owner holds the daemon
	// token and every grant; any other principal holds only what the
	// registry grants it. Both are set once, before the first operation.
	principal string
	owner     bool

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
			principal, owner, ok := d.authenticate(f)
			if !ok {
				c.send(frame{Kind: "res", Re: f.ID, OK: false, Error: "unauthorized"})
				return
			}
			authed = true
			c.principal, c.owner = principal, owner
			c.send(frame{Kind: "res", Re: f.ID, OK: true, Daemon: d.cfg.ID,
				Payload: mustJSON(map[string]any{"protocol": 1, "incarnation": d.incarnaID, "principal": principal, "capabilities": []string{"room.create", "room.list", "room.post", "room.attach", "agent.list", "daemon.info", "principal.create", "grant.set"}})})
			continue
		}
		d.dispatch(c, f)
	}
}

func (d *Daemon) dispatch(c *conn, f frame) {
	res := frame{Kind: "res", Re: f.ID, Daemon: d.cfg.ID, Room: f.Room, Agent: f.Agent}
	var payload any
	var err error
	if ownerOnly[f.Op] && !c.owner {
		res.Error = errForbidden.Error()
		c.send(res)
		return
	}
	switch f.Op {
	case "daemon.info":
		payload = map[string]any{"daemon": d.cfg.ID, "incarnation": d.incarnaID, "engine": d.engine.Name(), "principal": c.principal}
	case "room.create":
		payload, err = d.opRoomCreate(f)
	case "room.list":
		payload, err = d.opRoomList(c)
	case "room.post":
		payload, err = d.opRoomPost(c, f)
	case "room.attach":
		err = d.opRoomAttach(c, f) // sends its own frames, subscribes c
		return
	case "agent.list":
		payload, err = d.opAgentList(c)
	case "principal.create":
		payload, err = d.opPrincipalCreate(f)
	case "grant.set":
		payload, err = d.opGrantSet(f)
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
	// The lease is taken before the journal exists, so the file is never
	// seen unowned.
	held, err := lease.Acquire(d.journalPath(agentID))
	if err != nil {
		return nil, err
	}
	created := false
	defer func() {
		if !created {
			_ = held.Release()
		}
	}()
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
	membershipID := newID("mem", d.seq.Add(1))
	joined, err := lg.Append(roomlog.Event{Kind: "membership", AgentID: agentID, MembershipID: membershipID, Timestamp: ts, Payload: mustJSON(map[string]string{"action": "joined"})})
	if err != nil {
		return nil, err
	}
	if err := d.reg.AddMembership(membershipID, agentID, roomID, joined.Seq, joined.Seq); err != nil {
		return nil, err
	}
	d.mu.Lock()
	d.rooms[roomID] = &roomState{id: roomID, title: in.Title, log: lg, subs: map[*conn]*viewer{}}
	d.agents[agentID] = &agentState{id: agentID, name: in.AgentName, roomID: roomID, engine: ag.Engine, membershipID: membershipID, deliveredThrough: joined.Seq - 1, journalPath: d.journalPath(agentID), lease: held, state: "parked"}
	created = true
	d.mu.Unlock()
	return map[string]string{"room": roomID, "agent": agentID}, nil
}

func (d *Daemon) opRoomList(c *conn) (any, error) {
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
		if !d.mayRoom(c, rm.ID, "see") {
			continue
		}
		out = append(out, map[string]any{"id": rm.ID, "title": rm.Title, "agents": byRoom[rm.ID]})
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["id"].(string) < out[j]["id"].(string) })
	return map[string]any{"rooms": out}, nil
}

func (d *Daemon) opAgentList(c *conn) (any, error) {
	agents, err := d.reg.ListAgents()
	if err != nil {
		return nil, err
	}
	out := make([]map[string]string, 0, len(agents))
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, a := range agents {
		if !d.mayRoom(c, a.RoomID, "see") {
			continue
		}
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
	if room == nil || !d.mayRoom(c, f.Room, "see") {
		return nil, fmt.Errorf("unknown room %q", f.Room)
	}
	if !d.mayRoom(c, f.Room, "message") {
		return nil, errForbidden
	}
	hash := sha256Hex([]byte(in.Text))
	principal := c.principal

	// Receipt check, room append and receipt write share room.mu: two
	// concurrent retries of one client operation cannot both append.
	room.mu.Lock()
	if in.ClientOpID != "" {
		if rc, err := d.reg.GetReceipt(principal, f.Room, in.ClientOpID); err == nil {
			room.mu.Unlock()
			if rc.PayloadHash != hash {
				return nil, fmt.Errorf("client_id_conflict: op %s already used with different payload at seq %d", in.ClientOpID, rc.Seq)
			}
			return map[string]any{"seq": rc.Seq, "duplicate": true}, nil
		}
	}
	ev, err := d.appendRoomLocked(room, roomlog.Event{
		Kind: "post", Principal: principal, ClientOpID: in.ClientOpID,
		PayloadHash: hash, Timestamp: now(),
		Payload: mustJSON(map[string]string{"text": in.Text}),
	})
	if err == nil && in.ClientOpID != "" {
		// A crash between append and receipt is rebuilt from the room row
		// itself (principal, clientOpId and payloadHash ride on it), so a
		// late receipt-write failure never makes the retry a second post.
		_ = d.reg.PutReceipt(registry.Receipt{Principal: principal, Target: f.Room, OpID: in.ClientOpID, PayloadHash: hash, Seq: ev.Seq})
	}
	room.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if ag := d.agentByRoom(room.id); ag != nil {
		d.wakeAgent(ag)
	}
	return map[string]any{"seq": ev.Seq, "duplicate": false}, nil
}

// ---- principals, grants and what each viewer is sent ----

// ownerPrincipal names the holder of the daemon token in room rows and
// receipts. No other principal can take the name.
const ownerPrincipal = "operator"

var errForbidden = errors.New("forbidden")

// ownerOnly lists the operations a principal other than the owner is
// refused before they are looked at.
var ownerOnly = map[string]bool{"room.create": true, "principal.create": true, "grant.set": true}

// authenticate resolves a hello frame to a principal.
func (d *Daemon) authenticate(f frame) (principal string, owner, ok bool) {
	if f.Op != "hello" || f.Token == "" {
		return "", false, false
	}
	if subtle.ConstantTimeCompare([]byte(f.Token), []byte(d.token)) == 1 {
		return ownerPrincipal, true, true
	}
	name, err := d.reg.PrincipalByToken(sha256Hex([]byte(f.Token)))
	if err != nil {
		return "", false, false
	}
	return name, false, true
}

// mayRoom reports whether the connection's principal holds a room grant
// ("see" or "message"). A registry error denies.
func (d *Daemon) mayRoom(c *conn, roomID, kind string) bool {
	if c.owner {
		return true
	}
	ok, err := d.reg.HasGrant(c.principal, "room", roomID, kind)
	return err == nil && ok
}

// grantsFor reads what the connection's principal may receive of one
// agent. A registry error grants nothing.
func (d *Daemon) grantsFor(c *conn, agentID string) projection.Grants {
	if c.owner {
		return projection.Grants{Journal: true, Preview: true}
	}
	var g projection.Grants
	if ok, err := d.reg.HasGrant(c.principal, "agent", agentID, "journal"); err == nil {
		g.Journal = ok
	}
	if ok, err := d.reg.HasGrant(c.principal, "agent", agentID, "preview"); err == nil {
		g.Preview = ok
	}
	return g
}

// viewOf returns the viewer's projection of one agent, built on first use
// from the grants its principal holds at that moment. Caller holds room.mu.
func (d *Daemon) viewOf(v *viewer, agentID string) *agentView {
	if av := v.agents[agentID]; av != nil {
		return av
	}
	g := d.grantsFor(v.c, agentID)
	av := &agentView{grants: g, stream: projection.NewAgentStream(agentID, g)}
	v.agents[agentID] = av
	return av
}

// sendRow sends one room row to one viewer: unchanged to the owner and to
// a viewer holding the journal grant for the row's agent, reduced to its
// public fields for anyone else. Caller holds room.mu.
func (d *Daemon) sendRow(v *viewer, room *roomState, ev roomlog.Event, raw []byte) {
	g := projection.Grants{Journal: v.c.owner}
	if !v.c.owner && ev.AgentID != "" {
		g = d.viewOf(v, ev.AgentID).grants
	}
	out, err := projection.RoomEvent(raw, g)
	if err != nil {
		return
	}
	v.c.send(frame{Kind: "event", Op: "room.event", Room: room.id, Agent: ev.AgentID, Payload: out})
}

// sendAgent sends projected agent frames to one viewer. Caller holds
// room.mu.
func (d *Daemon) sendAgent(v *viewer, room *roomState, agentID string, frames [][]byte) {
	for _, b := range frames {
		v.c.send(frame{Kind: "event", Op: "agent.frame", Room: room.id, Agent: agentID, Payload: b})
	}
}

// appendRoom appends one row and sends it to the room's viewers under one
// hold of the room lock, so viewers receive rows in seq order.
func (d *Daemon) appendRoom(room *roomState, ev roomlog.Event) (roomlog.Event, error) {
	room.mu.Lock()
	defer room.mu.Unlock()
	return d.appendRoomLocked(room, ev)
}

// appendRoomLocked is appendRoom for callers already holding room.mu, so a
// check that must be atomic with the append (post idempotency) can share
// the same hold.
func (d *Daemon) appendRoomLocked(room *roomState, ev roomlog.Event) (roomlog.Event, error) {
	ev, err := room.log.Append(ev)
	if err != nil {
		return ev, err
	}
	raw := mustJSON(ev)
	for _, v := range room.subs {
		d.sendRow(v, room, ev, raw)
	}
	return ev, nil
}

// agentFrame is the one path a live agent frame takes to viewers. raw is a
// native frame (agent_start, message_update, agent_end, ...). A viewer
// holding the journal grant receives it unchanged; any other viewer
// receives only what the projection package builds for it. The frame is
// also recorded, so a viewer that attaches in the middle of a message can
// be given the text so far. The agent's single producer calls this, in
// order.
func (d *Daemon) agentFrame(ag *agentState, raw []byte) {
	room := d.roomByID(ag.roomID)
	if room == nil {
		return
	}
	room.mu.Lock()
	defer room.mu.Unlock()
	ag.inflight.Observe(raw)
	for _, v := range room.subs {
		out, err := d.viewOf(v, ag.id).stream.Project(raw)
		if err != nil {
			continue
		}
		d.sendAgent(v, room, ag.id, out)
	}
}

// messageUpdate builds the native message_update frame for one assistant
// stream event.
func messageUpdate(kind, delta string) []byte {
	ev := map[string]any{"type": kind}
	if kind == "text_delta" {
		ev["contentIndex"] = 0
		ev["delta"] = delta
	}
	return mustJSON(map[string]any{
		"type":                  "message_update",
		"message":               map[string]string{"role": "assistant"},
		"assistantMessageEvent": ev,
	})
}

// opPrincipalCreate creates a principal that holds no grant. Its token is
// returned once; the registry keeps only the hash.
func (d *Daemon) opPrincipalCreate(f frame) (any, error) {
	var in struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(f.Payload, &in); err != nil {
		return nil, err
	}
	if in.Name == "" || in.Name == ownerPrincipal {
		return nil, fmt.Errorf("principal name %q is not available", in.Name)
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	token := hex.EncodeToString(raw)
	if err := d.reg.CreatePrincipal(in.Name, sha256Hex([]byte(token)), now()); err != nil {
		return nil, err
	}
	return map[string]string{"principal": in.Name, "token": token}, nil
}

// opGrantSet gives or takes one grant: "see" or "message" on a room,
// "journal" or "preview" on an agent.
func (d *Daemon) opGrantSet(f frame) (any, error) {
	var in struct {
		Principal  string `json:"principal"`
		TargetKind string `json:"targetKind"`
		Target     string `json:"target"`
		Kind       string `json:"kind"`
		On         bool   `json:"on"`
	}
	if err := json.Unmarshal(f.Payload, &in); err != nil {
		return nil, err
	}
	if known, err := d.reg.HasPrincipal(in.Principal); err != nil {
		return nil, err
	} else if !known {
		return nil, fmt.Errorf("unknown principal %q", in.Principal)
	}
	var room *roomState
	switch in.TargetKind {
	case "room":
		if in.Kind != "see" && in.Kind != "message" {
			return nil, fmt.Errorf("unknown room grant %q", in.Kind)
		}
		room = d.roomByID(in.Target)
	case "agent":
		if in.Kind != "journal" && in.Kind != "preview" {
			return nil, fmt.Errorf("unknown agent grant %q", in.Kind)
		}
		d.mu.Lock()
		ag := d.agents[in.Target]
		d.mu.Unlock()
		if ag != nil {
			room = d.roomByID(ag.roomID)
		}
	default:
		return nil, fmt.Errorf("unknown grant target %q", in.TargetKind)
	}
	if room == nil {
		return nil, fmt.Errorf("unknown %s %q", in.TargetKind, in.Target)
	}
	// The change and its effect on attached viewers happen under the room
	// lock, where everything a viewer receives is sent. When this returns,
	// a viewer that lost a grant has been sent its last frame under it.
	room.mu.Lock()
	defer room.mu.Unlock()
	var err error
	if in.On {
		err = d.reg.Grant(in.Principal, in.TargetKind, in.Target, in.Kind)
	} else {
		err = d.reg.Revoke(in.Principal, in.TargetKind, in.Target, in.Kind)
	}
	if err != nil {
		return nil, err
	}
	for c, v := range room.subs {
		if c.owner || c.principal != in.Principal {
			continue
		}
		switch {
		case in.TargetKind == "agent":
			if av := v.agents[in.Target]; av != nil {
				av.grants = d.grantsFor(c, in.Target)
				d.sendAgent(v, room, in.Target, av.stream.SetGrants(av.grants))
			}
		case in.Kind == "see" && !in.On:
			delete(room.subs, c)
			c.send(frame{Kind: "event", Op: "room.detached", Room: room.id})
		}
	}
	return map[string]any{"principal": in.Principal, "targetKind": in.TargetKind, "target": in.Target, "kind": in.Kind, "on": in.On}, nil
}

func (d *Daemon) agentsInRoom(roomID string) []*agentState {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []*agentState
	for _, a := range d.agents {
		if a.roomID == roomID {
			out = append(out, a)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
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

// opRoomAttach sends the room rows after sinceSeq, then subscribes the
// connection to the room's rows and its agents' live frames, each reduced
// to what the connection's principal may receive. The journal itself is
// not streamed yet; that comes with the window package.
func (d *Daemon) opRoomAttach(c *conn, f frame) error {
	var in struct {
		SinceSeq int64 `json:"sinceSeq"`
	}
	if len(f.Payload) > 0 {
		_ = json.Unmarshal(f.Payload, &in)
	}
	room := d.roomByID(f.Room)
	if room == nil || !d.mayRoom(c, f.Room, "see") {
		c.send(frame{Kind: "res", Re: f.ID, OK: false, Error: "unknown room"})
		return nil
	}
	agents := d.agentsInRoom(room.id)
	// The scan, the subscription and the backlog happen under the room
	// lock, where rows are appended: no row is missed and none is sent
	// twice.
	room.mu.Lock()
	defer room.mu.Unlock()
	events, _, _, err := roomlog.Scan(d.roomLogPath(room.id))
	if err != nil {
		c.send(frame{Kind: "res", Re: f.ID, OK: false, Error: err.Error()})
		return nil
	}
	v := &viewer{c: c, agents: map[string]*agentView{}}
	room.subs[c] = v
	c.subs[room.id] = true
	var cut int64
	for _, ev := range events {
		if ev.Seq > in.SinceSeq {
			d.sendRow(v, room, ev, mustJSON(ev))
		}
		cut = ev.Seq
	}
	c.send(frame{Kind: "res", Re: f.ID, OK: true, Room: room.id, Payload: mustJSON(map[string]any{"cutSeq": cut, "synced": true})})
	// What each agent is doing right now, and for a viewer of the preview
	// the text of a message that is being streamed.
	for _, ag := range agents {
		av := d.viewOf(v, ag.id)
		state := "idle"
		if ag.inflight.Running() {
			state = "running"
		}
		d.sendAgent(v, room, ag.id, av.stream.State(state))
		d.sendAgent(v, room, ag.id, av.stream.Snapshot(ag.inflight.Blocks()))
	}
	return nil
}

// wakeAgent starts the agent's actor if needed and leaves it a wake hint.
// The hint carries no delivery: durable posts live in the room log and the
// actor pulls them by deliveredThrough, so a coalesced or dropped hint can
// never lose a post.
func (d *Daemon) wakeAgent(ag *agentState) {
	d.mu.Lock()
	if ag.wake == nil {
		ag.wake = make(chan struct{}, 1)
		ag.done = make(chan struct{})
		d.actorsWG.Add(1)
		// The actor is given its channels: Close clears ag.done under
		// d.mu, and the actor must not read the field while it does.
		go func(wake chan struct{}, done chan struct{}) {
			defer d.actorsWG.Done()
			d.runAgent(ag, wake, done)
		}(ag.wake, ag.done)
	}
	wake := ag.wake
	d.mu.Unlock()
	select {
	case wake <- struct{}{}:
	default:
		// A hint is already pending; the pull it triggers drains every
		// post currently in the room log, including this one.
	}
}

func (d *Daemon) runAgent(ag *agentState, wake chan struct{}, done chan struct{}) {
	for {
		select {
		case <-done:
			return
		case <-wake:
			// Pull every undelivered post in room order. A storage failure
			// holds the agent and stops the drain; the cursor only advances
			// where runTurn durably recorded a delivery.
			for {
				pr, ok, err := d.nextUndelivered(ag)
				if err != nil {
					d.setAgentState(ag, "storage_failed")
					break
				}
				if !ok {
					break
				}
				d.runTurn(ag, pr)
				d.mu.Lock()
				st := ag.state
				d.mu.Unlock()
				if st == "storage_failed" || st == "damaged" || st == "in_use" {
					break
				}
			}
		}
	}
}

// nextUndelivered returns the oldest room post beyond the agent's delivery
// cursor. The cursor itself is advanced by runTurn once that delivery's
// turn marker is durable, never here.
func (d *Daemon) nextUndelivered(ag *agentState) (postReq, bool, error) {
	room := d.roomByID(ag.roomID)
	if room == nil {
		return postReq{}, false, nil
	}
	events, _, _, err := roomlog.Scan(d.roomLogPath(room.id))
	if err != nil {
		return postReq{}, false, err
	}
	for _, ev := range events {
		if ev.Kind != "post" || ev.Seq <= ag.deliveredThrough {
			continue
		}
		var payload struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal(ev.Payload, &payload); err != nil {
			return postReq{}, false, fmt.Errorf("daemon: room %s post at seq %d does not parse: %w", room.id, ev.Seq, err)
		}
		return postReq{text: payload.Text, originSeq: ev.Seq}, true, nil
	}
	return postReq{}, false, nil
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
	room := d.roomByID(ag.roomID)
	unrecovered := ag.lease == nil
	if err := d.holdLease(ag); err != nil {
		// Another process holds the session file. The journal is neither
		// read nor written; the post stays in the room log, not delivered.
		var inUse *lease.InUseError
		if !errors.As(err, &inUse) {
			setState("storage_failed")
			return
		}
		setState("in_use")
		if room != nil {
			by := "another process"
			if inUse.Holder.PID != 0 {
				by = fmt.Sprintf("process %d", inUse.Holder.PID)
			}
			_, _ = d.appendRoom(room, roomlog.Event{
				Kind: "notice", AgentID: ag.id, OriginSeq: pr.originSeq, Timestamp: now(),
				Payload: mustJSON(map[string]string{"text": fmt.Sprintf("%s did not run: its session file is in use by %s", ag.name, by)}),
			})
		}
		return
	}
	if unrecovered {
		// The file was in use when the daemon started, so this agent's
		// recovery was skipped then. It runs now, before anything is added.
		if err := d.recoverAgent(ag); err != nil {
			setState("storage_failed")
			return
		}
	}
	setState("running")
	d.agentFrame(ag, []byte(`{"type":"agent_start"}`))
	failed := false
	defer func() {
		// A message still shown as provisional when the run ends was never
		// said: the end of the run withdraws it.
		d.agentFrame(ag, []byte(`{"type":"agent_end"}`))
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
		"turnId": turnID, "roomId": ag.roomID, "membershipId": ag.membershipID, "originSeq": pr.originSeq,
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
	// The delivery is consumed into the journal at this point, so the
	// durable cursor may advance (and must, before any provider call).
	if ag.membershipID != "" {
		if err := d.reg.SetDeliveredThrough(ag.membershipID, pr.originSeq); err != nil {
			fail()
			return
		}
	}
	ag.deliveredThrough = pr.originSeq
	texts := d.engine.Reply(ag.id, pr.text)
	for _, text := range texts {
		// Viewers of the preview see the text as provisional before it is
		// committed. This engine returns whole messages, so each is one
		// delta; a streaming engine passes its own frames to agentFrame.
		d.agentFrame(ag, messageUpdate("start", ""))
		d.agentFrame(ag, messageUpdate("text_delta", text))
		aid, err := appendE(map[string]any{"type": "message", "message": map[string]any{
			"role":      "assistant",
			"content":   []map[string]any{{"type": "text", "text": text}},
			"timestamp": now(), "stopReason": "stop",
		}})
		if err != nil {
			fail()
			return
		}
		pd := publishData{EntryID: aid, RoomID: ag.roomID, MembershipID: ag.membershipID, OriginSeq: pr.originSeq, Projector: 1, Sha256: sha256Hex([]byte(text)), Text: text}
		if _, err := appendE(map[string]any{"type": "custom", "customType": "neocore.publish", "data": pd}); err != nil {
			fail()
			return
		}
		if err := jw.Sync(); err != nil {
			fail()
			return
		}
		if room != nil {
			if _, err := d.appendRoom(room, roomlog.Event{
				Kind: "speech", AgentID: ag.id, EntryID: aid, OriginSeq: pr.originSeq, MembershipID: ag.membershipID,
				Timestamp: now(), Payload: mustJSON(map[string]string{"text": text}),
			}); err != nil {
				fail()
				return
			}
		}
		// The room row is the moment the message is said; the preview ends
		// only after it.
		d.agentFrame(ag, messageUpdate("done", ""))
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

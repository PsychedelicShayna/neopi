// Package registry is neocored's SQLite store. It is authoritative only
// for what cannot live in a log: links, IRC groups, grants, unique display
// names, post receipts and per-call gate decisions. Agent/room existence and
// cursors are derived from journals and room logs at startup and corrected
// into these tables; losing this file loses links/groups/grants (rebuilt
// default-deny), never journals.
package registry

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"

	_ "modernc.org/sqlite"
)

// Registry wraps the SQLite database (core.db, WAL, synchronous=FULL).
type Registry struct {
	db *sql.DB
}

const schema = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agents (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	room_id TEXT NOT NULL DEFAULT '',
	fleet_id TEXT NOT NULL DEFAULT '',
	engine TEXT NOT NULL DEFAULT 'hosted',
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL DEFAULT '',
	parent_room_id TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
	id TEXT PRIMARY KEY,
	agent_id TEXT NOT NULL,
	room_id TEXT NOT NULL,
	joined_seq INTEGER NOT NULL DEFAULT 0,
	left_seq INTEGER,
	history_from_seq INTEGER NOT NULL DEFAULT 0,
	delivered_through_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS links (
	id TEXT PRIMARY KEY,
	from_agent TEXT NOT NULL,
	to_agent TEXT NOT NULL,
	kind TEXT NOT NULL,
	created_at TEXT NOT NULL,
	inferred INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS groups_ (name TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS group_members (
	group_name TEXT NOT NULL,
	target_kind TEXT NOT NULL,
	target_id TEXT NOT NULL,
	PRIMARY KEY (group_name, target_kind, target_id)
);
CREATE TABLE IF NOT EXISTS grants (
	principal TEXT NOT NULL,
	target_kind TEXT NOT NULL,
	target_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	PRIMARY KEY (principal, target_kind, target_id, kind)
);
CREATE TABLE IF NOT EXISTS receipts (
	principal TEXT NOT NULL,
	target TEXT NOT NULL,
	op_id TEXT NOT NULL,
	payload_hash TEXT NOT NULL,
	seq INTEGER NOT NULL,
	PRIMARY KEY (principal, target, op_id)
);
CREATE TABLE IF NOT EXISTS gate_allows (
	agent_id TEXT NOT NULL,
	tool_call_id TEXT NOT NULL,
	decision TEXT NOT NULL,
	ticket TEXT NOT NULL DEFAULT '',
	at TEXT NOT NULL,
	PRIMARY KEY (agent_id, tool_call_id)
);
CREATE TABLE IF NOT EXISTS principals (
	name TEXT PRIMARY KEY,
	token_sha256 TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL
);
`

// Open opens (creating if needed) the registry at path and applies the
// schema. The database runs in WAL with synchronous=FULL: gate allows and
// receipts are durability barriers, not caches.
func Open(path string) (*Registry, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(1)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // one writer; the daemon serializes registry writes
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("registry schema: %w", err)
	}
	return &Registry{db: db}, nil
}

// Close closes the database.
func (r *Registry) Close() error { return r.db.Close() }

// Agent is one agents row.
type Agent struct {
	ID, Name, RoomID, FleetID, Engine, CreatedAt string
}

// ErrNameTaken reports a display-name collision. Per the owner's decision
// the agent itself chooses how to disambiguate; the daemon never suffixes.
var ErrNameTaken = errors.New("registry: display name already taken in this daemon")

// CreateAgent inserts an agent. A duplicate display name returns
// ErrNameTaken so the agent can choose another name.
func (r *Registry) CreateAgent(a Agent) error {
	_, err := r.db.Exec(
		`INSERT INTO agents(id,name,room_id,fleet_id,engine,created_at) VALUES(?,?,?,?,?,?)`,
		a.ID, a.Name, a.RoomID, a.FleetID, a.Engine, a.CreatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			return ErrNameTaken
		}
		return err
	}
	return nil
}

// CreateRoom inserts a room row.
func (r *Registry) CreateRoom(id, title, parentRoomID, createdAt string) error {
	_, err := r.db.Exec(
		`INSERT INTO rooms(id,title,parent_room_id,created_at) VALUES(?,?,?,?)`,
		id, title, parentRoomID, createdAt)
	return err
}

// Room is one rooms row.
type Room struct {
	ID, Title, ParentRoomID, CreatedAt string
}

// ListRooms returns all rooms in creation order.
func (r *Registry) ListRooms() ([]Room, error) {
	rows, err := r.db.Query(`SELECT id,title,parent_room_id,created_at FROM rooms ORDER BY created_at,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Room
	for rows.Next() {
		var rm Room
		if err := rows.Scan(&rm.ID, &rm.Title, &rm.ParentRoomID, &rm.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, rm)
	}
	return out, rows.Err()
}

// ListAgents returns all agents in creation order.
func (r *Registry) ListAgents() ([]Agent, error) {
	rows, err := r.db.Query(`SELECT id,name,room_id,fleet_id,engine,created_at FROM agents ORDER BY created_at,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Agent
	for rows.Next() {
		var a Agent
		if err := rows.Scan(&a.ID, &a.Name, &a.RoomID, &a.FleetID, &a.Engine, &a.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// Receipt is a durable post receipt for idempotent submission.
type Receipt struct {
	Principal, Target, OpID, PayloadHash string
	Seq                                  int64
}

// PutReceipt records a post receipt. A duplicate (principal,target,op id)
// returns ErrReceiptExists; callers then load and compare the hash.
var ErrReceiptExists = errors.New("registry: receipt already exists")

func (r *Registry) PutReceipt(rc Receipt) error {
	_, err := r.db.Exec(
		`INSERT INTO receipts(principal,target,op_id,payload_hash,seq) VALUES(?,?,?,?,?)`,
		rc.Principal, rc.Target, rc.OpID, rc.PayloadHash, rc.Seq)
	if err != nil {
		if isUniqueViolation(err) {
			return ErrReceiptExists
		}
		return err
	}
	return nil
}

// GetReceipt loads a receipt, or sql.ErrNoRows.
func (r *Registry) GetReceipt(principal, target, opID string) (Receipt, error) {
	var rc Receipt
	rc.Principal, rc.Target, rc.OpID = principal, target, opID
	err := r.db.QueryRow(
		`SELECT payload_hash,seq FROM receipts WHERE principal=? AND target=? AND op_id=?`,
		principal, target, opID).Scan(&rc.PayloadHash, &rc.Seq)
	return rc, err
}

// RecordGateAllow durably records a gate decision before the host is
// released to execute (the allow half of the tool-start boundary).
func (r *Registry) RecordGateAllow(agentID, toolCallID, decision, ticket, at string) error {
	_, err := r.db.Exec(
		`INSERT OR REPLACE INTO gate_allows(agent_id,tool_call_id,decision,ticket,at) VALUES(?,?,?,?,?)`,
		agentID, toolCallID, decision, ticket, at)
	return err
}

// GateDecision returns the recorded decision for a call, or sql.ErrNoRows.
// After a lost registry, callers treat a started call with no allow row as
// "started, effects unknown" (the conservative reading).
func (r *Registry) GateDecision(agentID, toolCallID string) (string, error) {
	var d string
	err := r.db.QueryRow(
		`SELECT decision FROM gate_allows WHERE agent_id=? AND tool_call_id=?`,
		agentID, toolCallID).Scan(&d)
	return d, err
}

// Grant records a see/message/control (or journal) grant.
func (r *Registry) Grant(principal, targetKind, targetID, kind string) error {
	_, err := r.db.Exec(
		`INSERT OR IGNORE INTO grants(principal,target_kind,target_id,kind) VALUES(?,?,?,?)`,
		principal, targetKind, targetID, kind)
	return err
}

// HasGrant reports whether a grant exists.
func (r *Registry) HasGrant(principal, targetKind, targetID, kind string) (bool, error) {
	var n int
	err := r.db.QueryRow(
		`SELECT COUNT(*) FROM grants WHERE principal=? AND target_kind=? AND target_id=? AND kind=?`,
		principal, targetKind, targetID, kind).Scan(&n)
	return n > 0, err
}

// Revoke removes a grant. Revoking a grant that does not exist is not an
// error.
func (r *Registry) Revoke(principal, targetKind, targetID, kind string) error {
	_, err := r.db.Exec(
		`DELETE FROM grants WHERE principal=? AND target_kind=? AND target_id=? AND kind=?`,
		principal, targetKind, targetID, kind)
	return err
}

// ErrPrincipalExists reports a principal name that is already taken.
var ErrPrincipalExists = errors.New("registry: principal already exists")

// CreatePrincipal records a principal other than the daemon's owner. Only
// the hash of its token is stored: the token itself is shown once, to
// whoever created the principal.
func (r *Registry) CreatePrincipal(name, tokenSHA256, createdAt string) error {
	_, err := r.db.Exec(
		`INSERT INTO principals(name,token_sha256,created_at) VALUES(?,?,?)`,
		name, tokenSHA256, createdAt)
	if isUniqueViolation(err) {
		return ErrPrincipalExists
	}
	return err
}

// PrincipalByToken returns the principal a token hash belongs to, or
// sql.ErrNoRows.
func (r *Registry) PrincipalByToken(tokenSHA256 string) (string, error) {
	var name string
	err := r.db.QueryRow(`SELECT name FROM principals WHERE token_sha256=?`, tokenSHA256).Scan(&name)
	return name, err
}

// HasPrincipal reports whether a principal of that name exists.
func (r *Registry) HasPrincipal(name string) (bool, error) {
	var n int
	err := r.db.QueryRow(`SELECT COUNT(*) FROM principals WHERE name=?`, name).Scan(&n)
	return n > 0, err
}

func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(err.Error(), "UNIQUE constraint failed")
}

// AddMembership records one agent stay in a room.
func (r *Registry) AddMembership(id, agentID, roomID string, joinedSeq, historyFromSeq int64) error {
	_, err := r.db.Exec(
		`INSERT INTO memberships(id,agent_id,room_id,joined_seq,history_from_seq,delivered_through_seq) VALUES(?,?,?,?,?,?)`,
		id, agentID, roomID, joinedSeq, historyFromSeq, historyFromSeq-1)
	return err
}

// OpenMembership returns the id and deliveredThrough cursor of the agent's
// current (not left) stay in the room, or sql.ErrNoRows.
func (r *Registry) OpenMembership(agentID, roomID string) (string, int64, error) {
	var id string
	var delivered int64
	err := r.db.QueryRow(
		`SELECT id,delivered_through_seq FROM memberships WHERE agent_id=? AND room_id=? AND left_seq IS NULL ORDER BY joined_seq DESC LIMIT 1`,
		agentID, roomID).Scan(&id, &delivered)
	return id, delivered, err
}

// SetDeliveredThrough advances a membership's delivery cursor.
func (r *Registry) SetDeliveredThrough(membershipID string, seq int64) error {
	_, err := r.db.Exec(
		`UPDATE memberships SET delivered_through_seq=? WHERE id=? AND delivered_through_seq<?`,
		seq, membershipID, seq)
	return err
}

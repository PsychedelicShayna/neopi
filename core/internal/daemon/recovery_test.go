package daemon

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"neocore/internal/journal"
	"neocore/internal/modelport"
	"neocore/internal/roomlog"
)

func offlineRoom(t *testing.T) (Config, string, string) {
	t.Helper()
	cfg := Config{Home: t.TempDir(), ID: "default", Sync: journal.SyncFull}
	d, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	c := dialAuthed(t, d)
	res := c.call("room.create", "", "", map[string]string{"title": "recovery", "agentName": "Recovered"})
	var out struct{ Room, Agent string }
	if err := json.Unmarshal(res.Payload, &out); err != nil || !res.OK {
		t.Fatalf("create: %+v %v", res, err)
	}
	_ = c.nc.Close()
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	return cfg, out.Room, out.Agent
}

func appendFileBytes(t *testing.T, path string, fragment []byte) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.Write(fragment); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
}

func TestRecoverySetsAsideTornJournalAndRoomTails(t *testing.T) {
	cfg, roomID, agentID := offlineRoom(t)
	dir := Layout(cfg.Home, cfg.ID)
	paths := []string{
		filepath.Join(dir, "agents", agentID, "journal.jsonl"),
		filepath.Join(dir, "rooms", roomID, "room.jsonl"),
	}
	fragment := []byte(`{"incomplete":`)
	prefixes := make([][]byte, len(paths))
	for i, path := range paths {
		var err error
		prefixes[i], err = os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		appendFileBytes(t, path, fragment)
	}
	d, err := Start(cfg)
	if err != nil {
		t.Fatalf("torn append prevented restart: %v", err)
	}
	defer d.Close()
	if d.agents[agentID].state != "parked" {
		t.Fatalf("agent state = %q, want parked", d.agents[agentID].state)
	}
	for i, path := range paths {
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, prefixes[i]) {
			t.Fatalf("complete prefix changed at %s: %v", path, err)
		}
		sidecars, err := filepath.Glob(path + ".torn.*")
		if err != nil || len(sidecars) != 1 {
			t.Fatalf("torn sidecars at %s: %v (%v)", path, sidecars, err)
		}
		preserved, err := os.ReadFile(sidecars[0])
		if err != nil || !bytes.Equal(preserved, fragment) {
			t.Fatalf("torn evidence changed: %q (%v)", preserved, err)
		}
	}
}

func appendRecoveryEntry(t *testing.T, w *journal.Writer, id, parent, typ string, fields map[string]any) {
	t.Helper()
	entry := map[string]any{"type": typ, "id": id, "parentId": nil, "timestamp": now()}
	if parent != "" {
		entry["parentId"] = parent
	}
	for k, v := range fields {
		entry[k] = v
	}
	raw, err := journal.MarshalJSON(entry)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Append(raw); err != nil {
		t.Fatal(err)
	}
}

func TestRecoveryPublishesStoredBytesAndRecordsInterruptionOnce(t *testing.T) {
	cfg, roomID, agentID := offlineRoom(t)
	cfg.Port = &modelport.Scripted{} // any automatic request would be visible
	dir := Layout(cfg.Home, cfg.ID)
	roomPath := filepath.Join(dir, "rooms", roomID, "room.jsonl")
	lg, err := roomlog.Open(roomPath)
	if err != nil {
		t.Fatal(err)
	}
	post, err := lg.Append(roomlog.Event{Kind: "post", Principal: "operator", Timestamp: now(),
		ClientOpID: "unfinished", PayloadHash: sha256Hex([]byte("request")), Payload: mustJSON(map[string]string{"text": "request"})})
	if err != nil {
		t.Fatal(err)
	}
	// Entry ids are scoped to journals, not the whole room. Another
	// speaker's equal id cannot suppress this agent's pending publication.
	_, err = lg.Append(roomlog.Event{Kind: "speech", AgentID: "other-agent", EntryID: "answer", Timestamp: now(),
		Payload: mustJSON(map[string]string{"text": "other speaker"})})
	if err != nil {
		t.Fatal(err)
	}
	_ = lg.Close()
	journalPath := filepath.Join(dir, "agents", agentID, "journal.jsonl")
	w, err := journal.Open(journalPath, journal.SyncFull)
	if err != nil {
		t.Fatal(err)
	}
	appendRecoveryEntry(t, w, "u", "", "message", map[string]any{"message": map[string]any{
		"role": "user", "content": "request", "timestamp": unixMillis(),
	}})
	appendRecoveryEntry(t, w, "t", "u", "custom", map[string]any{"customType": "neocore.turn", "data": map[string]any{
		"turnId": "unfinished-turn", "roomId": roomID, "originSeq": post.Seq,
	}})
	reply := modelport.TextReply("stored projected bytes")
	appendRecoveryEntry(t, w, "answer", "t", "message", map[string]any{"message": reply[len(reply)-1].Message})
	appendRecoveryEntry(t, w, "publish", "answer", "custom", map[string]any{
		"customType": "neocore.publish", "data": publishData{EntryID: "answer", RoomID: roomID,
			OriginSeq: post.Seq, Projector: 1, Text: "stored projected bytes", Sha256: sha256Hex([]byte("stored projected bytes"))},
	})
	_ = w.Close()
	appendFileBytes(t, journalPath, []byte(`{"unfinished-end":`))
	appendFileBytes(t, roomPath, []byte(`{"unfinished-room-row":`))

	for restart := range 2 {
		d, err := Start(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if d.agents[agentID].state != "interrupted" {
			t.Errorf("restart %d state = %q, want interrupted", restart, d.agents[agentID].state)
		}
		events := scanRoom(t, cfg.Home, roomID)
		ownSpeech := 0
		for _, ev := range events {
			if ev.Kind == "speech" && ev.AgentID == agentID {
				ownSpeech++
				if !ev.Recovered || ev.EntryID != "answer" || !bytes.Contains(ev.Payload, []byte("stored projected bytes")) {
					t.Errorf("recovered row = %+v", ev)
				}
			}
		}
		if ownSpeech != 1 {
			t.Errorf("restart %d own speech rows = %d, want one", restart, ownSpeech)
		}
		scan, err := journal.Scan(journalPath)
		if err != nil {
			t.Fatal(err)
		}
		interruptions := 0
		for _, e := range scan.Entries {
			var marker struct {
				CustomType string                          `json:"customType"`
				Data       struct{ TurnID, Reason string } `json:"data"`
			}
			_ = json.Unmarshal(e.Raw, &marker)
			if marker.CustomType == "neocore.interrupted" {
				interruptions++
				if marker.Data.TurnID != "unfinished-turn" || marker.Data.Reason != "daemon_restart" {
					t.Errorf("restart marker = %+v", marker)
				}
			}
		}
		if interruptions != 1 {
			t.Errorf("restart %d interruption markers = %d, want one", restart, interruptions)
		}
		if err := d.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if calls := cfg.Port.(*modelport.Scripted).Requests(); len(calls) != 0 {
		t.Fatalf("recovery replayed a model request: %d calls", len(calls))
	}
}

func TestRecoveryDoesNotTruncateMalformedCompleteJournalRow(t *testing.T) {
	cfg, _, agentID := offlineRoom(t)
	path := filepath.Join(Layout(cfg.Home, cfg.ID), "agents", agentID, "journal.jsonl")
	appendFileBytes(t, path, []byte("not-json\n"))
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	d, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if d.agents[agentID].state != "damaged" {
		t.Fatalf("state = %q, want damaged", d.agents[agentID].state)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("accepted-history damage was altered: %v", err)
	}
	if sidecars, _ := filepath.Glob(path + ".torn.*"); len(sidecars) != 0 {
		t.Fatalf("complete row was misclassified as a torn append: %v", sidecars)
	}
}

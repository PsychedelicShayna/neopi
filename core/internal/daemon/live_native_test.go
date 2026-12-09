package daemon

import (
	"database/sql"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"neocore/internal/journal"
	"neocore/internal/modelport"
)

// TestNativeLiveAPIKey is opt-in operator evidence, not a hermetic test.
// Its named throwaway profile may contain ONLY the API-key providers the
// owner authorized. It never opens the owner's store and will refuse an
// OAuth/refreshable credential before launching any provider code.
func TestNativeLiveAPIKey(t *testing.T) {
	profile, model := os.Getenv("NEOCORE_LIVE_PROFILE"), os.Getenv("NEOCORE_LIVE_MODEL")
	if profile == "" || model == "" {
		t.Skip("NEOCORE_LIVE_PROFILE and NEOCORE_LIVE_MODEL are not set")
	}
	if !filepath.IsAbs(profile) {
		t.Fatal("live profile must be an absolute throwaway path")
	}
	provider, _, found := strings.Cut(model, "/")
	if !found || (provider != "zai" && provider != "opencode-go" && provider != "openrouter") {
		t.Fatal("live native fixture permits only the owner's authorized API-key providers")
	}
	db, err := sql.Open("sqlite", "file:"+filepath.Join(profile, "agent.db")+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	var disallowed int
	err = db.QueryRow(`SELECT COUNT(*) FROM auth_credentials
		WHERE credential_type <> 'api_key' OR provider NOT IN ('zai','opencode-go','openrouter')`).Scan(&disallowed)
	_ = db.Close()
	if err != nil || disallowed != 0 {
		t.Fatalf("refusing live fixture with refreshable/unapproved credentials (count %d, validation error %v)", disallowed, err)
	}

	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Fatal(err)
	}
	repo, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	// A short private socket path avoids Unix's pathname length limit when
	// the test's HOME/state roots live on the workstation's scratch disk.
	socketDir, err := os.MkdirTemp("", "npi-live-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(socketDir) })
	proc, err := modelport.Start(modelport.Launch{
		Bun: bun, Entry: filepath.Join(repo, "core/service/main.ts"), Dir: repo,
		Socket: filepath.Join(socketDir, "model.sock"),
		Env: []string{
			"HOME=" + root, "PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8", "TZ=UTC",
			"PI_CODING_AGENT_DIR=" + profile, "XDG_CONFIG_HOME=" + filepath.Join(root, "config"),
			"XDG_CACHE_HOME=" + filepath.Join(root, "cache"), "XDG_STATE_HOME=" + filepath.Join(root, "state"),
			"XDG_DATA_HOME=" + filepath.Join(root, "data"),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proc.Stop() })
	d, err := Start(Config{Home: root, ID: "default", Sync: journal.SyncFull,
		Port: proc.Service, ModelID: model})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	w := &world{d: d, owner: dialToken(t, d, d.Token())}
	created := w.owner.call("room.create", "", "", map[string]string{"title": "live", "agentName": "Native"})
	var ids struct{ Room, Agent string }
	if err := json.Unmarshal(created.Payload, &ids); err != nil || !created.OK {
		t.Fatalf("create: %+v %v", created, err)
	}
	w.room, w.agent = ids.Room, ids.Agent
	watcher := dialToken(t, d, d.Token())
	_ = watcher.nc.SetReadDeadline(time.Now().Add(3 * time.Minute))
	attachOwner(t, watcher, w.room)
	w.post(t, "Reply with only NEOCORE_LIVE_OK.", "live-api-op")
	watcher.until(func(f frame) bool { return f.Op == "agent.frame" && decode(f).Type == "agent_end" })
	messages := assistantMessages(t, d, w.agent)
	if len(messages) != 1 {
		res := w.owner.call("agent.list", "", "", nil)
		t.Fatalf("live native turn has %d assistant messages; state %s", len(messages), res.Payload)
	}
	var message struct {
		API      string `json:"api"`
		Provider string `json:"provider"`
		Model    string `json:"model"`
		Content  []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage struct {
			TotalTokens int `json:"totalTokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(messages[0], &message); err != nil {
		t.Fatal(err)
	}
	if message.API == "" || message.Provider != provider || message.Model == "" || message.Usage.TotalTokens == 0 {
		t.Fatalf("live message metadata missing (api %q, provider %q, model %q, totalTokens %d)",
			message.API, message.Provider, message.Model, message.Usage.TotalTokens)
	}
	var text strings.Builder
	for _, block := range message.Content {
		if block.Type == "text" {
			text.WriteString(block.Text)
		}
	}
	if !strings.Contains(text.String(), "NEOCORE_LIVE_OK") {
		t.Fatalf("live native answer did not contain the fixture marker: %q", text.String())
	}
	if speech := roomSpeechTexts(scanRoom(t, root, w.room)); len(speech) != 1 || speech[0] != text.String() {
		t.Fatalf("room speech does not match terminal assistant text: %v", speech)
	}
	t.Logf("Live native turn: %s/%s via %s, %d tokens, text %q", message.Provider, message.Model, message.API, message.Usage.TotalTokens, text.String())
}

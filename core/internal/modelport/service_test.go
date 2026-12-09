package modelport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"neocore/internal/jsprobe"
)

// ---- against a canned server: what the reader does with a bad wire ----

// canned serves one fixed response body on a Unix socket.
func canned(t *testing.T, status int, contentType, body string) *Service {
	t.Helper()
	dir, err := os.MkdirTemp("", "mp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "s.sock")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer canned" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return &Service{Socket: socket, Token: "canned"}
}

func sse(frames ...string) string {
	var b strings.Builder
	b.WriteString(": keepalive\n\n")
	for _, f := range frames {
		b.WriteString("data: " + f + "\n\n")
	}
	return b.String()
}

func lastErr(t *testing.T, s Stream) error {
	t.Helper()
	for range 10_000 {
		if _, err := s.Next(); err != nil {
			return err
		}
	}
	t.Fatal("the stream never ended")
	return nil
}

func TestReaderRefusesWhatIsNotACompleteReply(t *testing.T) {
	const secret = "CANARY-reply-text"
	cases := []struct {
		name string
		body string
		max  int
		want error
	}{
		{"the connection ends mid-reply", sse(`{"type":"start"}`, `{"type":"text_delta","contentIndex":0,"delta":"half"}`), 0, io.ErrUnexpectedEOF},
		{"the end marker comes before a terminal event", sse(`{"type":"start"}`, `[DONE]`), 0, io.ErrUnexpectedEOF},
		{"a frame is longer than the wire allows", sse(`{"type":"text_delta","contentIndex":0,"delta":"` + strings.Repeat("a", maxFrameBytes) + `"}`), 0, ErrFrameTooLarge},
		{"the final message is larger than the limit", sse(`{"type":"done_chunk","data":"{\"role\":"}`, `{"type":"done_chunk","data":"\"assistant\"}"}`, `{"type":"done","reason":"stop"}`), 12, ErrMessageTooLarge},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := canned(t, 200, "text/event-stream", tc.body)
			svc.MaxMessageBytes = tc.max
			stream, err := svc.Stream(context.Background(), []byte(`{}`))
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			if err := lastErr(t, stream); !errors.Is(err, tc.want) {
				t.Fatalf("stream ended with %v, want %v", err, tc.want)
			}
		})
	}
	t.Run("a frame that is not JSON is refused without being quoted", func(t *testing.T) {
		svc := canned(t, 200, "text/event-stream", sse(`{"type":"text_delta","delta":"`+secret))
		stream, err := svc.Stream(context.Background(), []byte(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		defer stream.Close()
		err = lastErr(t, stream)
		if errors.Is(err, io.EOF) || strings.Contains(err.Error(), secret) {
			t.Fatalf("stream ended with %q", err)
		}
	})
	t.Run("a final message that is not JSON is refused", func(t *testing.T) {
		svc := canned(t, 200, "text/event-stream", sse(`{"type":"done_chunk","data":"{\"role\":"}`, `{"type":"done","reason":"stop"}`, `[DONE]`))
		stream, err := svc.Stream(context.Background(), []byte(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		defer stream.Close()
		if ev, err := stream.Next(); err == nil {
			t.Fatalf("got %+v, want an error", ev)
		}
	})
	t.Run("an answer that is not an event stream is refused", func(t *testing.T) {
		svc := canned(t, 200, "application/json", `{"message":{}}`)
		var refused *RequestError
		if _, err := svc.Stream(context.Background(), []byte(`{}`)); !errors.As(err, &refused) || refused.Class != ClassFatal {
			t.Fatalf("Stream = %v", err)
		}
	})
}

func TestRefusedRequestsCarryAClass(t *testing.T) {
	for status, class := range map[int]string{400: ClassFatal, 401: ClassFatal, 404: ClassFatal, 429: ClassRetryable, 499: ClassAborted, 502: ClassRetryable} {
		svc := canned(t, status, "application/json", `{"error":{"type":"some_error","message":"why"}}`)
		var refused *RequestError
		_, err := svc.Stream(context.Background(), []byte(`{}`))
		if !errors.As(err, &refused) || refused.Status != status || refused.Class != class || refused.Kind != "some_error" || refused.Text != "why" {
			t.Errorf("status %d: %+v (%v), want class %s", status, refused, err, class)
		}
	}
	gone := &Service{Socket: filepath.Join(t.TempDir(), "absent.sock"), Token: "x"}
	var refused *RequestError
	if _, err := gone.Stream(context.Background(), []byte(`{}`)); !errors.As(err, &refused) || refused.Status != 0 || refused.Class != ClassRetryable {
		t.Errorf("no service listening: %v", err)
	}
}

// ---- against the real service with a scripted provider ----

type health struct {
	Slim struct {
		Streams, Open, Stalled, TooLarge int
		QueuedBytes, MaxQueuedBytes      int64
	} `json:"slim"`
	Fixture struct {
		Requests, Aborted int
		FloodChars        int64
	} `json:"fixture"`
}

func fixture(t *testing.T, limits string) *Process {
	t.Helper()
	bun := jsprobe.Bun(t)
	root := jsprobe.Root(t)
	dir, err := os.MkdirTemp("", "mp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	var args []string
	if limits != "" {
		args = []string{"--limits", limits}
	}
	var stderr strings.Builder
	p, err := Start(Launch{
		Bun: bun, Entry: filepath.Join(root, "core", "service", "fixture.ts"), Dir: root,
		Env: jsprobe.Env(t), Socket: filepath.Join(dir, "s.sock"), Args: args, Stderr: &stderr,
	})
	if err != nil {
		t.Fatalf("start the fixture service: %v\n%s", err, stderr.String())
	}
	t.Cleanup(func() {
		if err := p.Stop(); err != nil {
			t.Errorf("stop the fixture service: %v", err)
		}
		if _, err := os.Stat(p.Service.Socket); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the service left its socket behind: %v", err)
		}
	})
	return p
}

func (p *Process) health(t *testing.T) health {
	t.Helper()
	raw, err := p.Service.Health(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var h health
	if err := json.Unmarshal(raw, &h); err != nil {
		t.Fatal(err)
	}
	return h
}

func (p *Process) settle(t *testing.T, what string, ok func(health) bool) health {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		h := p.health(t)
		if ok(h) {
			return h
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: never reached; last health %+v", what, h)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func request(model string) []byte {
	return []byte(`{"modelId":"fixture/` + model + `","context":{"systemPrompt":["be brief"],"messages":[{"role":"user","content":"hi","timestamp":1}]},"options":{}}`)
}

func pull(t *testing.T, s Stream) []Event {
	t.Helper()
	var out []Event
	for {
		ev, err := s.Next()
		if errors.Is(err, io.EOF) {
			return out
		}
		if err != nil {
			t.Fatalf("Next after %d event(s): %v", len(out), err)
		}
		out = append(out, ev)
	}
}

// The package's "done when", first half: what the deltas add up to, and
// the final message, are the message the unmodified route returns.
func TestSlimStreamReassemblesToTheSameMessage(t *testing.T) {
	p := fixture(t, "")
	ctx := context.Background()

	// The reference: the same request, not streamed, through the route's
	// own non-streaming path, which this package does not touch.
	res, err := p.Service.do(ctx, http.MethodPost, "/v1/pi/stream", []byte(strings.Replace(string(request("talk")), `"options":{}`, `"options":{},"stream":false`, 1)))
	if err != nil {
		t.Fatal(err)
	}
	var reference struct {
		Message any `json:"message"`
	}
	err = json.NewDecoder(res.Body).Decode(&reference)
	_ = res.Body.Close()
	if err != nil || reference.Message == nil {
		t.Fatalf("reference reply: %v (status %d)", err, res.StatusCode)
	}

	stream, err := p.Service.Stream(ctx, request("talk"))
	if err != nil {
		t.Fatal(err)
	}
	events := pull(t, stream)
	if err := stream.Close(); err != nil {
		t.Fatal(err)
	}
	last := events[len(events)-1]
	if last.Type != EventDone || last.Reason != "toolUse" {
		t.Fatalf("last event = %s %q", last.Type, last.Reason)
	}
	var got any
	if err := json.Unmarshal(last.Message, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, reference.Message) {
		t.Errorf("the streamed final message differs from the unstreamed one\n got  %.300s\n want %.300v", last.Message, reference.Message)
	}

	var message struct {
		Content []struct {
			Type, Text, Thinking, ID, Name string
			Arguments                      any
		} `json:"content"`
	}
	if err := json.Unmarshal(last.Message, &message); err != nil {
		t.Fatal(err)
	}
	deltas := map[int]*strings.Builder{}
	kinds := map[int]string{}
	var call Event
	for _, ev := range events {
		switch ev.Type {
		case EventTextDelta, EventThinkingDelta, EventToolCallDelta:
			if deltas[ev.ContentIndex] == nil {
				deltas[ev.ContentIndex] = &strings.Builder{}
			}
			deltas[ev.ContentIndex].WriteString(ev.Delta)
			kinds[ev.ContentIndex] = ev.Type
		case EventToolCallStart:
			call = ev
		}
	}
	if len(message.Content) != 3 || len(deltas) != 3 {
		t.Fatalf("%d block(s) in the message, deltas for %d", len(message.Content), len(deltas))
	}
	for i, block := range message.Content {
		streamed := deltas[i].String()
		switch block.Type {
		case "thinking":
			if kinds[i] != EventThinkingDelta || streamed != block.Thinking {
				t.Errorf("block %d: thinking deltas gave %q, message holds %q", i, streamed, block.Thinking)
			}
		case "text":
			if kinds[i] != EventTextDelta || streamed != block.Text {
				t.Errorf("block %d: text deltas (%d bytes) differ from the message's text (%d bytes)", i, len(streamed), len(block.Text))
			}
			if len(block.Text) < 100_000 || !strings.Contains(block.Text, "路径") || !strings.Contains(block.Text, "\u2028") || !strings.Contains(block.Text, "🙂") {
				t.Errorf("block %d: the fixture text lost its long tail or its unusual characters", i)
			}
		case "toolCall":
			var args any
			if err := json.Unmarshal([]byte(streamed), &args); err != nil || !reflect.DeepEqual(args, block.Arguments) {
				t.Errorf("block %d: argument deltas gave %q, message holds %v", i, streamed, block.Arguments)
			}
			if call.ContentIndex != i || call.ToolCallID != block.ID || call.ToolName != block.Name || block.ID == "" {
				t.Errorf("block %d: toolcall_start said %q %q, message holds %q %q", i, call.ToolCallID, call.ToolName, block.ID, block.Name)
			}
		}
	}
	if h := p.health(t); h.Slim.Open != 0 || h.Slim.QueuedBytes != 0 || h.Fixture.Requests != 2 {
		t.Errorf("after the reply: %+v", h)
	}
}

// The package's "done when", second half. A reader stops pulling while the
// provider keeps producing. The service must hold a bounded backlog, stop
// the provider, and say why; a second reader must not notice.
func TestStalledReaderIsCutOffWithBoundedMemory(t *testing.T) {
	const hardBytes = 8 << 20
	p := fixture(t, fmt.Sprintf(`{"softBytes":%d,"softStallMs":300,"hardBytes":%d}`, 1<<20, hardBytes))
	ctx := context.Background()
	stalled, err := p.Service.Stream(ctx, request("flood"))
	if err != nil {
		t.Fatal(err)
	}
	defer stalled.Close()
	if ev, err := stalled.Next(); err != nil || ev.Type != EventStart {
		t.Fatalf("first event = %+v, %v", ev, err)
	}

	// While that reader takes nothing, another reply runs to its end.
	healthy, err := p.Service.Stream(ctx, request("talk"))
	if err != nil {
		t.Fatal(err)
	}
	if events := pull(t, healthy); events[len(events)-1].Type != EventDone {
		t.Fatalf("the healthy stream ended with %+v", events[len(events)-1])
	}
	_ = healthy.Close()

	h := p.settle(t, "the stalled reader is cut off and the provider stopped", func(h health) bool {
		return h.Slim.Stalled == 1 && h.Fixture.Aborted == 1
	})
	produced := h.Fixture.FloodChars
	if h.Slim.MaxQueuedBytes > hardBytes+(64<<10) {
		t.Errorf("the service held %d bytes for one reader; the limit is %d", h.Slim.MaxQueuedBytes, hardBytes)
	}
	if h.Slim.MaxQueuedBytes < 1<<20 {
		t.Errorf("only %d bytes were ever queued: the reader was not behind, so this proved nothing", h.Slim.MaxQueuedBytes)
	}
	if h.Slim.QueuedBytes > 16<<10 {
		t.Errorf("%d bytes still queued after the cut; the backlog was not dropped", h.Slim.QueuedBytes)
	}
	time.Sleep(150 * time.Millisecond)
	if after := p.health(t).Fixture.FloodChars; after != produced {
		t.Errorf("the provider went on producing after the cut: %d then %d characters", produced, after)
	}

	// The reader comes back. It gets what was already on its way, then the
	// reason, and never a done.
	var last Event
	for {
		ev, err := stalled.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("Next on the cut stream: %v", err)
		}
		last = ev
	}
	if last.Type != EventError || last.Failure == nil || last.Failure.Class != ClassConsumerStalled {
		t.Fatalf("the cut stream ended with %+v (%+v)", last, last.Failure)
	}
	p.settle(t, "the cut stream is released", func(h health) bool { return h.Slim.Open == 0 && h.Slim.QueuedBytes == 0 })
}

func TestCancellingTheContextStopsTheProvider(t *testing.T) {
	p := fixture(t, "")
	ctx, cancel := context.WithCancel(context.Background())
	stream, err := p.Service.Stream(ctx, request("slow"))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	for {
		ev, err := stream.Next()
		if err != nil {
			t.Fatal(err)
		}
		if ev.Type == EventTextDelta {
			break
		}
	}
	cancel()
	if err := lastErr(t, stream); !errors.Is(err, context.Canceled) {
		t.Fatalf("Next after cancel = %v, want context.Canceled", err)
	}
	p.settle(t, "the provider request is aborted", func(h health) bool { return h.Fixture.Aborted == 1 && h.Slim.Open == 0 })

	// Closing a stream before its end does the same.
	second, err := p.Service.Stream(context.Background(), request("silent"))
	if err != nil {
		t.Fatal(err)
	}
	// This provider says nothing, and the stream pipeline in front of it
	// passes no event on until there is content, so there is nothing to
	// pull. The request has reached the provider once it is counted.
	p.settle(t, "the second request reaches the provider", func(h health) bool { return h.Fixture.Requests == 2 })
	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
	p.settle(t, "closing early aborts the provider request", func(h health) bool { return h.Fixture.Aborted == 2 && h.Slim.Open == 0 })
}

func TestFailuresArriveClassifiedWithUsage(t *testing.T) {
	p := fixture(t, `{"replyChars":2097152}`)
	cases := []struct {
		model, class string
		retryAfter   int64
	}{
		{"fail-retry", ClassRetryable, 2000},
		{"fail-limit", ClassUsageLimit, 0},
		{"fail-overflow", ClassContextOverflow, 0},
		{"fail-fatal", ClassFatal, 0},
		{"huge", ClassReplyTooLarge, 0},
	}
	for _, tc := range cases {
		stream, err := p.Service.Stream(context.Background(), request(tc.model))
		if err != nil {
			t.Fatalf("%s: %v", tc.model, err)
		}
		events := pull(t, stream)
		_ = stream.Close()
		last := events[len(events)-1]
		if last.Type != EventError || last.Failure == nil {
			t.Errorf("%s: ended with %+v", tc.model, last)
			continue
		}
		var usage struct{ Input, Output int }
		_ = json.Unmarshal(last.Failure.Usage, &usage)
		if last.Failure.Class != tc.class || last.Failure.RetryAfterMs != tc.retryAfter || usage.Input != 11 || usage.Output != 7 {
			t.Errorf("%s: class %q retry %d usage %s; want class %q retry %d and the provider's usage",
				tc.model, last.Failure.Class, last.Failure.RetryAfterMs, last.Failure.Usage, tc.class, tc.retryAfter)
		}
		for _, ev := range events {
			if ev.Type == EventDone || len(ev.Message) > 0 {
				t.Errorf("%s: a failed reply delivered a message", tc.model)
			}
		}
	}
	if h := p.health(t); h.Slim.TooLarge != 1 || h.Slim.Open != 0 {
		t.Errorf("health after the failures: %+v", h)
	}

	var refused *RequestError
	if _, err := p.Service.Stream(context.Background(), request("no-such-model")); !errors.As(err, &refused) || refused.Status != 404 {
		t.Errorf("unknown model: %v", err)
	}
	stranger := &Service{Socket: p.Service.Socket, Token: "not-the-token"}
	if _, err := stranger.Stream(context.Background(), request("talk")); !errors.As(err, &refused) || refused.Status != 401 {
		t.Errorf("wrong token: %v", err)
	}
	if _, err := stranger.Health(context.Background()); !errors.As(err, &refused) || refused.Status != 401 {
		t.Errorf("health with the wrong token: %v", err)
	}
	if info, err := os.Stat(p.Service.Socket); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("socket mode = %v, %v; want 0600", info.Mode().Perm(), err)
	}
}

// A provider can think for longer than the listener's default idle limit
// (about 12 s on Bun 1.4.4). A reply that is silent that long must still
// be open: without the listener's own limit raised, the connection is
// dropped and the engine sees a broken stream on every slow model.
func TestSilentReplyOutlivesTheListenersDefaultIdleLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("waits 14 s of real time for the listener's idle limit")
	}
	p := fixture(t, "")
	ctx, cancel := context.WithTimeout(context.Background(), 14*time.Second)
	defer cancel()
	stream, err := p.Service.Stream(ctx, request("silent"))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if ev, err := stream.Next(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("after 14 s of silence: %+v, %v; want the caller's own deadline", ev, err)
	}
}

// A service that dies in the middle of a reply must not look like the end
// of a message.
func TestServiceDeathMidReplyIsABrokenStream(t *testing.T) {
	p := fixture(t, "")
	stream, err := p.Service.Stream(context.Background(), request("slow"))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	for {
		ev, err := stream.Next()
		if err != nil {
			t.Fatal(err)
		}
		if ev.Type == EventTextDelta {
			break
		}
	}
	if err := p.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-p.Done()
	if err := lastErr(t, stream); errors.Is(err, io.EOF) {
		t.Fatal("the stream ended cleanly after its service was killed")
	}
	_ = os.Remove(p.Service.Socket) // a killed service cannot remove it
}

// TestLiveModelAnswersThroughTheService talks to a real provider through
// the real service entry. It runs only when NEOCORE_LIVE_PROFILE names a
// prepared temporary profile and NEOCORE_LIVE_MODEL a model that profile
// can reach ("provider/id"). The profile must hold nothing that can be
// refreshed: an API key, or an access token without its refresh token.
func TestLiveModelAnswersThroughTheService(t *testing.T) {
	profile, model := os.Getenv("NEOCORE_LIVE_PROFILE"), os.Getenv("NEOCORE_LIVE_MODEL")
	if profile == "" || model == "" {
		t.Skip("NEOCORE_LIVE_PROFILE and NEOCORE_LIVE_MODEL are not set; no provider is called")
	}
	bun := jsprobe.Bun(t)
	root := jsprobe.Root(t)
	env := jsprobe.Env(t)
	for i, kv := range env {
		if strings.HasPrefix(kv, "PI_CODING_AGENT_DIR=") {
			env[i] = "PI_CODING_AGENT_DIR=" + profile
		}
	}
	dir, err := os.MkdirTemp("", "mp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	var stderr strings.Builder
	p, err := Start(Launch{
		Bun: bun, Entry: filepath.Join(root, "core", "service", "main.ts"), Dir: dir,
		Env: env, Socket: filepath.Join(dir, "s.sock"), Stderr: &stderr,
	})
	if err != nil {
		t.Fatalf("start the service: %v\n%s", err, stderr.String())
	}
	t.Cleanup(func() { _ = p.Stop() })

	body, err := json.Marshal(map[string]any{
		"modelId": model,
		"context": map[string]any{
			"systemPrompt": []string{"You answer with exactly the one word the user asks for and nothing else."},
			"messages":     []map[string]any{{"role": "user", "content": "Say the word: neocore", "timestamp": time.Now().UnixMilli()}},
		},
		"options": map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	began := time.Now()
	stream, err := p.Service.Stream(ctx, body)
	if err != nil {
		t.Fatalf("Stream: %v\n%s", err, stderr.String())
	}
	defer stream.Close()
	events := pull(t, stream)
	last := events[len(events)-1]
	if last.Type != EventDone {
		t.Fatalf("the reply ended with %s: %+v", last.Type, last.Failure)
	}
	var message struct {
		Provider, Model, StopReason string
		Content                     []struct{ Type, Text string }
		Usage                       struct{ Input, Output int }
	}
	if err := json.Unmarshal(last.Message, &message); err != nil {
		t.Fatal(err)
	}
	streamed := map[int]string{}
	for _, ev := range events {
		if ev.Type == EventTextDelta {
			streamed[ev.ContentIndex] += ev.Delta
		}
	}
	said := ""
	for i, block := range message.Content {
		if block.Type != "text" {
			continue
		}
		said += block.Text
		if streamed[i] != block.Text {
			t.Errorf("block %d: deltas gave %q, the message holds %q", i, streamed[i], block.Text)
		}
	}
	if !strings.Contains(strings.ToLower(said), "neocore") {
		t.Errorf("the model said %q", said)
	}
	if message.Usage.Output <= 0 {
		t.Errorf("no output usage reported: %+v", message.Usage)
	}
	t.Logf("%s/%s answered %q in %s: %d event(s), usage in %d out %d, stop %s",
		message.Provider, message.Model, said, time.Since(began).Round(time.Millisecond), len(events), message.Usage.Input, message.Usage.Output, message.StopReason)
}

// The real service opens a credential store. It must start only on a
// profile it was pointed at, and never on one under the account's ~/.omp.
func TestRealServiceRefusesADefaultOrOwnProfile(t *testing.T) {
	bun := jsprobe.Bun(t)
	root := jsprobe.Root(t)
	for _, tc := range []struct {
		name    string
		profile func(home string) string // "" leaves the variable unset
		want    string
	}{
		{"no profile named", func(string) string { return "" }, "PI_CODING_AGENT_DIR is not set"},
		{"a profile under ~/.omp", func(home string) string { return filepath.Join(home, ".omp", "agent") }, "refusing to open the profile"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var env []string
			home := ""
			for _, kv := range jsprobe.Env(t) {
				if v, ok := strings.CutPrefix(kv, "HOME="); ok {
					home = v
				}
				if !strings.HasPrefix(kv, "PI_CODING_AGENT_DIR=") {
					env = append(env, kv)
				}
			}
			if profile := tc.profile(home); profile != "" {
				env = append(env, "PI_CODING_AGENT_DIR="+profile)
			}
			dir, err := os.MkdirTemp("", "mp")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(dir) })
			var stderr strings.Builder
			p, err := Start(Launch{
				Bun: bun, Entry: filepath.Join(root, "core", "service", "main.ts"), Dir: dir,
				Env: env, Socket: filepath.Join(dir, "s.sock"), Stderr: &stderr,
			})
			if err == nil {
				_ = p.Stop()
				t.Fatal("the service started")
			}
			if !strings.Contains(stderr.String(), tc.want) {
				t.Errorf("stderr does not say %q:\n%.600s", tc.want, stderr.String())
			}
			if _, err := os.Stat(filepath.Join(home, ".omp")); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("the refused service created %s", filepath.Join(home, ".omp"))
			}
		})
	}
}

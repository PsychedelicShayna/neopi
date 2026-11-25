package modelport

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Service is the Port backed by the daemon service (core/service): the
// pi-native route on a Unix socket, answering in the slim encoding.
//
// Nothing is read from the socket until Next is called, so an engine that
// stops pulling holds the service back; the service cuts off a reader that
// stays behind and reports it as ClassConsumerStalled.
type Service struct {
	// Socket is the path of the service's Unix socket.
	Socket string
	// Token is the bearer the service was started with.
	Token string
	// MaxMessageBytes bounds the final message of one reply. Zero means
	// DefaultMaxMessageBytes.
	MaxMessageBytes int

	once   sync.Once
	client *http.Client
}

// DefaultMaxMessageBytes is above anything the service delivers: its own
// limit is 32 Mi characters of content, at most six bytes each on the wire.
const DefaultMaxMessageBytes = 256 << 20

// maxFrameBytes is the longest line the reader accepts. The service cuts
// every frame well below it (FRAME_CHARS in slim.ts).
const maxFrameBytes = 128 << 10

// ErrFrameTooLarge reports a frame longer than the service ever sends.
var ErrFrameTooLarge = errors.New("modelport: frame exceeds the wire's frame limit")

// ErrMessageTooLarge reports a final message above MaxMessageBytes.
var ErrMessageTooLarge = errors.New("modelport: final message exceeds the configured limit")

// RequestError reports a request the service refused before any stream
// began: nothing was produced and nothing is owed.
type RequestError struct {
	// Status is the HTTP status, or 0 when the service could not be reached.
	Status int
	// Kind is the service's error type ("invalid_request_error", ...).
	Kind string
	Text string
	// Class is the engine-facing class, from the status alone.
	Class string
}

func (e *RequestError) Error() string {
	if e.Status == 0 {
		return "modelport: model service unreachable: " + e.Text
	}
	return fmt.Sprintf("modelport: model service refused the request (%d %s): %s", e.Status, e.Kind, e.Text)
}

func classOfStatus(status int) string {
	switch {
	case status == 499:
		return ClassAborted
	case status == 408, status == 429, status >= 500:
		return ClassRetryable
	default:
		return ClassFatal
	}
}

func (s *Service) http() *http.Client {
	s.once.Do(func() {
		s.client = &http.Client{Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", s.Socket)
			},
			DisableCompression:  true,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     30 * time.Second,
		}}
	})
	return s.client
}

func (s *Service) do(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://neocore"+path, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+s.Token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := s.http().Do(req)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, &RequestError{Class: ClassRetryable, Text: err.Error()}
	}
	return res, nil
}

func refusal(res *http.Response) *RequestError {
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	out := &RequestError{Status: res.StatusCode, Class: classOfStatus(res.StatusCode)}
	var body struct {
		Error json.RawMessage `json:"error"`
	}
	var detail struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &body) == nil && json.Unmarshal(body.Error, &detail) == nil {
		out.Kind, out.Text = detail.Type, detail.Message
	} else if json.Unmarshal(body.Error, &out.Text) != nil {
		out.Text = http.StatusText(res.StatusCode)
	}
	return out
}

// Health returns the service's /healthz document.
func (s *Service) Health(ctx context.Context) (json.RawMessage, error) {
	res, err := s.do(ctx, http.MethodGet, "/healthz", nil)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, refusal(res)
	}
	return io.ReadAll(io.LimitReader(res.Body, 1<<20))
}

// Stream implements Port.
func (s *Service) Stream(ctx context.Context, body []byte) (Stream, error) {
	reqCtx, cancel := context.WithCancel(ctx)
	res, err := s.do(reqCtx, http.MethodPost, "/v1/pi/stream", body)
	if err != nil {
		cancel()
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		refused := refusal(res)
		_ = res.Body.Close()
		cancel()
		return nil, refused
	}
	if !strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		_ = res.Body.Close()
		cancel()
		return nil, &RequestError{Status: res.StatusCode, Class: ClassFatal, Text: "the service did not answer with an event stream"}
	}
	limit := s.MaxMessageBytes
	if limit <= 0 {
		limit = DefaultMaxMessageBytes
	}
	return &serviceStream{
		ctx: ctx, cancel: cancel, body: res.Body,
		r: bufio.NewReaderSize(res.Body, maxFrameBytes), limit: limit,
	}, nil
}

type serviceStream struct {
	ctx     context.Context // the caller's: its error is what a cancelled Next reports
	cancel  context.CancelFunc
	body    io.ReadCloser
	r       *bufio.Reader
	message []byte // the final message's JSON text, as its pieces arrive
	limit   int
	ended   bool
	closed  bool
}

type wireEvent struct {
	Type         string          `json:"type"`
	ContentIndex int             `json:"contentIndex"`
	Delta        string          `json:"delta"`
	ID           string          `json:"id"`
	ToolName     string          `json:"toolName"`
	Data         string          `json:"data"`
	Reason       string          `json:"reason"`
	Class        string          `json:"class"`
	ErrorMessage string          `json:"errorMessage"`
	RetryAfterMs int64           `json:"retryAfterMs"`
	Usage        json.RawMessage `json:"usage"`
}

func (s *serviceStream) Next() (Event, error) {
	if s.closed {
		return Event{}, errors.New("modelport: stream is closed")
	}
	if s.ended {
		return Event{}, io.EOF
	}
	for {
		line, err := s.r.ReadSlice('\n')
		if err != nil {
			if errors.Is(err, bufio.ErrBufferFull) {
				return Event{}, ErrFrameTooLarge
			}
			if ctxErr := s.ctx.Err(); ctxErr != nil {
				return Event{}, ctxErr
			}
			if errors.Is(err, io.EOF) {
				return Event{}, io.ErrUnexpectedEOF
			}
			return Event{}, fmt.Errorf("modelport: read from the model service: %w", err)
		}
		data, isData := bytes.CutPrefix(bytes.TrimRight(line, "\r\n"), []byte("data: "))
		if !isData {
			continue // a blank separator, a keepalive comment, or a field this reader does not use
		}
		if string(data) == "[DONE]" {
			// The end of the stream without a terminal event before it.
			return Event{}, io.ErrUnexpectedEOF
		}
		var in wireEvent
		if err := json.Unmarshal(data, &in); err != nil {
			// Never quote the frame: it may hold a reply's text.
			return Event{}, errors.New("modelport: unreadable frame from the model service")
		}
		switch in.Type {
		case "done_chunk":
			if len(s.message)+len(in.Data) > s.limit {
				return Event{}, ErrMessageTooLarge
			}
			s.message = append(s.message, in.Data...)
		case EventDone:
			if !json.Valid(s.message) {
				return Event{}, errors.New("modelport: the final message is not valid JSON")
			}
			s.ended = true
			return Event{Type: EventDone, Reason: in.Reason, Message: s.message}, nil
		case EventError:
			s.ended = true
			class := in.Class
			if class == "" {
				class = ClassFatal
			}
			return Event{Type: EventError, Reason: in.Reason, Failure: &Failure{
				Class: class, Text: in.ErrorMessage, RetryAfterMs: in.RetryAfterMs, Usage: in.Usage,
			}}, nil
		case EventStart:
			return Event{Type: EventStart}, nil
		case EventTextStart, EventTextEnd, EventThinkingStart, EventThinkingEnd, EventToolCallEnd, EventImageEnd:
			return Event{Type: in.Type, ContentIndex: in.ContentIndex}, nil
		case EventTextDelta, EventThinkingDelta, EventToolCallDelta:
			return Event{Type: in.Type, ContentIndex: in.ContentIndex, Delta: in.Delta}, nil
		case EventToolCallStart:
			return Event{Type: in.Type, ContentIndex: in.ContentIndex, ToolCallID: in.ID, ToolName: in.ToolName}, nil
		default:
			// An event type added to the wire later carries nothing an
			// engine of this build relies on.
		}
	}
}

func (s *serviceStream) Close() error {
	if s.closed {
		return nil
	}
	s.closed = true
	if s.ended {
		// Read the end marker so the connection can be used again.
		_, _ = io.Copy(io.Discard, io.LimitReader(s.body, 4<<10))
	}
	err := s.body.Close()
	s.cancel()
	return err
}

package modelport

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"
)

// Launch describes how to start one daemon service process.
type Launch struct {
	// Bun is the bun executable and Entry the service's entry module
	// (core/service/main.ts, or fixture.ts in tests).
	Bun, Entry string
	// Dir is the process's working directory.
	Dir string
	// Env is the whole environment of the process. It is never inherited:
	// the service opens the profile its environment names.
	Env []string
	// Socket is where the service listens. Its directory must be private.
	Socket string
	// Args are passed after the socket and token arguments.
	Args []string
	// Stderr receives the service's diagnostics; nil discards them.
	Stderr io.Writer
	// ReadyTimeout bounds the wait for the service to listen. Zero means 60 s.
	ReadyTimeout time.Duration
}

// Process is a running daemon service.
type Process struct {
	// Service is the port to it.
	Service *Service

	cmd       *exec.Cmd
	stdin     io.WriteCloser
	tokenFile string
	done      chan struct{}
}

// Start launches the service and returns once it listens. The service
// holds its standard input open and exits when it closes, so it cannot
// outlive the process that started it, however that process ends.
func Start(l Launch) (*Process, error) {
	if l.Env == nil {
		return nil, errors.New("modelport: refusing to start the service with an inherited environment")
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	token := hex.EncodeToString(raw)
	tokenFile := l.Socket + ".token"
	_ = os.Remove(tokenFile)
	if err := os.WriteFile(tokenFile, []byte(token+"\n"), 0o600); err != nil {
		return nil, err
	}
	args := append([]string{"--no-env-file", l.Entry, "--socket", l.Socket, "--token-file", tokenFile}, l.Args...)
	cmd := exec.Command(l.Bun, args...)
	cmd.Dir, cmd.Env, cmd.Stderr = l.Dir, l.Env, l.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = os.Remove(tokenFile)
		return nil, fmt.Errorf("modelport: start the model service: %w", err)
	}
	p := &Process{
		Service: &Service{Socket: l.Socket, Token: token},
		cmd:     cmd, stdin: stdin, tokenFile: tokenFile, done: make(chan struct{}),
	}
	ready := make(chan error, 1)
	go func() {
		r := bufio.NewReader(stdout)
		line, err := r.ReadBytes('\n')
		var hello struct {
			Ready bool `json:"ready"`
		}
		switch {
		case err != nil:
			ready <- errors.New("modelport: the model service exited before it listened")
		case json.Unmarshal(line, &hello) != nil || !hello.Ready:
			ready <- errors.New("modelport: the model service did not report ready")
		default:
			ready <- nil
		}
		_, _ = io.Copy(io.Discard, r)
		_ = cmd.Wait()
		close(p.done)
	}()
	timeout := l.ReadyTimeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	select {
	case err := <-ready:
		if err != nil {
			_ = p.Stop()
			return nil, err
		}
	case <-time.After(timeout):
		_ = p.Stop()
		return nil, errors.New("modelport: the model service did not listen in time")
	}
	return p, nil
}

// Done is closed when the service process has exited.
func (p *Process) Done() <-chan struct{} { return p.done }

// Stop asks the service to exit by closing its input, and kills it if it
// has not gone within five seconds.
func (p *Process) Stop() error {
	_ = p.stdin.Close()
	defer os.Remove(p.tokenFile)
	select {
	case <-p.done:
		return nil
	case <-time.After(5 * time.Second):
		_ = p.cmd.Process.Kill()
		<-p.done
		return errors.New("modelport: the model service had to be killed")
	}
}

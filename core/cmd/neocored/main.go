// Command neocored is the NeoCore daemon and its headless ctl client.
//
//	neocored serve [--home DIR] [--daemon ID]
//	neocored ctl [--home DIR] [--daemon ID] <rooms|agents|post <room> <text...>|create <title> <agentName>>
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"neocore/internal/daemon"
	"neocore/internal/journal"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		os.Exit(serveCmd(os.Args[2:]))
	case "ctl":
		os.Exit(ctlCmd(os.Args[2:]))
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: neocored serve|ctl [flags] [args]")
}

func homeDefault() string {
	if v := os.Getenv("NEOCORE_HOME"); v != "" {
		return v
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".npic")
}

func serveCmd(args []string) int {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	home := fs.String("home", homeDefault(), "NEOCORE_HOME")
	id := fs.String("daemon", "default", "daemon id")
	syncMode := fs.String("journal-sync", "full", "full|process")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	mode := journal.SyncFull
	if *syncMode == "process" {
		mode = journal.SyncProcess
	}
	d, err := daemon.Start(daemon.Config{Home: *home, ID: *id, Sync: mode})
	if err != nil {
		fmt.Fprintln(os.Stderr, "neocored:", err)
		return 1
	}
	fmt.Printf("neocored %s serving %s\n", *id, d.SocketPath())
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	_ = d.Close()
	return 0
}

func ctlCmd(args []string) int {
	fs := flag.NewFlagSet("ctl", flag.ExitOnError)
	home := fs.String("home", homeDefault(), "NEOCORE_HOME")
	id := fs.String("daemon", "default", "daemon id")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	rest := fs.Args()
	if len(rest) == 0 {
		usage()
		return 2
	}
	dir := daemon.Layout(*home, *id)
	tok, err := os.ReadFile(filepath.Join(dir, "auth.token"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "ctl: read token:", err)
		return 1
	}
	nc, err := daemon.Dial(filepath.Join(dir, "daemon.sock"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "ctl: dial:", err)
		return 1
	}
	defer nc.Close()
	cl := &ctlClient{nc: nc, sc: bufio.NewScanner(nc)}
	cl.sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	_ = nc.SetReadDeadline(time.Now().Add(15 * time.Second))
	if res := cl.call(daemon.Frame{Op: "hello", Token: strings.TrimSpace(string(tok))}); !res.OK {
		fmt.Fprintln(os.Stderr, "ctl: hello refused")
		return 1
	}
	var res daemon.Frame
	switch rest[0] {
	case "rooms":
		res = cl.call(daemon.Frame{Op: "room.list"})
	case "agents":
		res = cl.call(daemon.Frame{Op: "agent.list"})
	case "create":
		if len(rest) < 3 {
			fmt.Fprintln(os.Stderr, "ctl create <title> <agentName>")
			return 2
		}
		res = cl.call(daemon.Frame{Op: "room.create", Payload: mustJSON(map[string]string{"title": rest[1], "agentName": rest[2]})})
	case "post":
		if len(rest) < 3 {
			fmt.Fprintln(os.Stderr, "ctl post <room> <text...>")
			return 2
		}
		res = cl.call(daemon.Frame{Op: "room.post", Room: rest[1], Payload: mustJSON(map[string]string{"text": strings.Join(rest[2:], " ")})})
	default:
		fmt.Fprintln(os.Stderr, "ctl: unknown op", rest[0])
		return 2
	}
	if !res.OK {
		fmt.Fprintln(os.Stderr, "ctl:", res.Error)
		return 1
	}
	var pretty any
	if err := json.Unmarshal(res.Payload, &pretty); err == nil {
		out, _ := json.MarshalIndent(pretty, "", "  ")
		fmt.Println(string(out))
	}
	return 0
}

type ctlClient struct {
	nc net.Conn
	sc *bufio.Scanner
	n  int
}

func (c *ctlClient) call(f daemon.Frame) daemon.Frame {
	c.n++
	f.Kind = "req"
	f.ID = fmt.Sprintf("ctl-%d", c.n)
	if err := daemon.SendFrame(c.nc, f); err != nil {
		return daemon.Frame{Error: err.Error()}
	}
	for c.sc.Scan() {
		var got daemon.Frame
		if err := json.Unmarshal(c.sc.Bytes(), &got); err == nil && got.Kind == "res" && got.Re == f.ID {
			return got
		}
	}
	return daemon.Frame{Error: "connection closed"}
}

func mustJSON(v any) json.RawMessage {
	b, _ := journal.MarshalJSON(v)
	return b
}

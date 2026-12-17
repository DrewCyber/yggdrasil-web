package node

import (
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// TestEchoBetweenNodes links two routers over a WebSocket listener and
// exchanges TCP traffic between their Yggdrasil addresses through the
// network stacks. Nothing in it is browser-specific; the wasm build runs the
// same code.
func TestEchoBetweenNodes(t *testing.T) {
	log := func(level, line string) { t.Logf("%s: %s", level, line) }
	listen := "ws://127.0.0.1:" + freePort(t) + "?origin=*"

	b, err := New(Options{Listen: []string{listen}}, log)
	if err != nil {
		t.Fatalf("start listener node: %v", err)
	}
	defer b.Stop()

	target := net.JoinHostPort(b.Address(), "8080")
	ln, err := b.ListenTCP(target)
	if err != nil {
		t.Fatalf("listen for echo on %s: %v", target, err)
	}
	defer ln.Close()
	go serveEcho(ln)

	a, err := New(Options{}, log)
	if err != nil {
		t.Fatalf("start client node: %v", err)
	}
	defer a.Stop()

	if err := a.AddPeer(strings.SplitN(listen, "?", 2)[0]); err != nil {
		t.Fatalf("add peer: %v", err)
	}
	waitForLink(t, a)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	rtt, err := a.Echo(ctx, target, "hello over yggdrasil")
	if err != nil {
		t.Fatalf("echo to %s: %v", target, err)
	}
	t.Logf("echo round trip in %s", rtt)
}

func serveEcho(ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go func() {
			defer conn.Close()
			_, _ = io.Copy(conn, conn)
		}()
	}
}

func waitForLink(t *testing.T, n *Node) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		for _, p := range n.Status().Peers {
			if p.Up {
				return
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("no link came up within 30s")
}

func freePort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("find a free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatalf("close probe listener: %v", err)
	}
	return fmt.Sprint(port)
}

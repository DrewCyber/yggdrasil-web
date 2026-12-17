package node

import (
	"fmt"
	"io"
	"net"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// linkedPair starts two nodes connected over a WebSocket link: b listens, a
// dials it. Nothing in it is browser-specific; the wasm build runs the same
// code.
func linkedPair(t *testing.T) (a, b *Node) {
	t.Helper()
	log := func(level, line string) { t.Logf("%s: %s", level, line) }
	listen := "ws://127.0.0.1:" + freePort(t) + "?origin=*"

	b, err := New(Options{Listen: []string{listen}}, log)
	if err != nil {
		t.Fatalf("start listener node: %v", err)
	}
	t.Cleanup(func() { _ = b.Stop() })

	a, err = New(Options{}, log)
	if err != nil {
		t.Fatalf("start client node: %v", err)
	}
	t.Cleanup(func() { _ = a.Stop() })

	if err := a.AddPeer(strings.SplitN(listen, "?", 2)[0]); err != nil {
		t.Fatalf("add peer: %v", err)
	}
	waitForLink(t, a)
	return a, b
}

// pingLog collects the events of a session without ever blocking it.
type pingLog struct {
	mu     sync.Mutex
	events []PingEvent
	done   chan struct{}
}

func newPingLog() *pingLog {
	return &pingLog{done: make(chan struct{})}
}

func (l *pingLog) onEvent(event PingEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.events = append(l.events, event)
	if event.Done {
		close(l.done)
	}
}

func (l *pingLog) snapshot() []PingEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]PingEvent(nil), l.events...)
}

// await returns the events of the session once it has ended.
func (l *pingLog) await(t *testing.T) []PingEvent {
	t.Helper()
	select {
	case <-l.done:
	case <-time.After(30 * time.Second):
		t.Fatalf("the ping session did not end: %+v", l.snapshot())
	}
	return l.snapshot()
}

func lastEvent(t *testing.T, events []PingEvent) PingEvent {
	t.Helper()
	last := events[len(events)-1]
	if !last.Done {
		t.Fatalf("the last event is not the end of the session: %+v", events)
	}
	return last
}

// TestPingBetweenNodes sends ICMPv6 echo requests from one Yggdrasil address
// to the other through the network stacks.
func TestPingBetweenNodes(t *testing.T) {
	a, b := linkedPair(t)
	l := newPingLog()
	opts := PingOptions{Count: 5, Timeout: 2 * time.Second, Interval: 300 * time.Millisecond}
	if err := a.StartPing(b.Address(), opts, l.onEvent); err != nil {
		t.Fatalf("start ping: %v", err)
	}

	var summary PingSummary
	for _, event := range l.await(t) {
		summary.Add(event)
	}
	t.Logf("ping summary: %+v", summary)

	// A probe to a destination the node has not talked to yet can be lost
	// to the overlay's path lookup.
	if summary.Reason != "completed" || summary.Sent != 5 || summary.Received < 1 {
		t.Fatalf("got %+v, want 5 sent with at least one answered, completed", summary)
	}
	loss := 100 * float64(5-summary.Received) / 5
	if summary.LossPct != loss || summary.MinMs <= 0 || summary.MinMs > summary.AvgMs || summary.AvgMs > summary.MaxMs {
		t.Fatalf("the summary does not add up: %+v", summary)
	}
}

// TestPingStop ends an open-ended session: its final event reports the stop,
// and nothing follows it.
func TestPingStop(t *testing.T) {
	a, b := linkedPair(t)
	l := newPingLog()
	opts := PingOptions{Timeout: 2 * time.Second, Interval: 50 * time.Millisecond}
	if err := a.StartPing(b.Address(), opts, l.onEvent); err != nil {
		t.Fatalf("start ping: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	a.StopPing()

	events := l.await(t)
	if last := lastEvent(t, events); last.Reason != "stopped" {
		t.Fatalf("the session ended with %+v, want reason stopped", last)
	}
	time.Sleep(200 * time.Millisecond)
	if n := len(l.snapshot()); n != len(events) {
		t.Fatalf("%d events arrived after StopPing returned", n-len(events))
	}
}

// TestPingReplace checks that one session runs at a time: a new one ends the
// previous one first.
func TestPingReplace(t *testing.T) {
	a, b := linkedPair(t)
	first, second := newPingLog(), newPingLog()
	opts := PingOptions{Interval: 50 * time.Millisecond}
	if err := a.StartPing(b.Address(), opts, first.onEvent); err != nil {
		t.Fatalf("start first ping: %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	opts.Count = 2
	if err := a.StartPing(b.Address(), opts, second.onEvent); err != nil {
		t.Fatalf("start second ping: %v", err)
	}

	if last := lastEvent(t, first.await(t)); last.Reason != "stopped" {
		t.Fatalf("the replaced session ended with %+v, want reason stopped", last)
	}
	if last := lastEvent(t, second.await(t)); last.Reason != "completed" {
		t.Fatalf("the new session ended with %+v, want reason completed", last)
	}
}

// TestStartPingRejectsOtherAddresses covers what a pasted TCP address or a
// public IPv6 address produces.
func TestStartPingRejectsOtherAddresses(t *testing.T) {
	n, err := New(Options{}, func(string, string) {})
	if err != nil {
		t.Fatalf("start node: %v", err)
	}
	t.Cleanup(func() { _ = n.Stop() })

	for _, address := range []string{"not an address", "2001:db8::1", net.JoinHostPort(n.Address(), "80")} {
		err := n.StartPing(address, PingOptions{Count: 1}, func(PingEvent) {})
		if err == nil {
			t.Errorf("pinging %q was accepted", address)
		}
	}
}

// TestTCPBetweenNodes exchanges bytes over a TCP connection between the two
// Yggdrasil addresses through the network stacks. The browser build exposes
// this path as the forward; the tests use it through a listening socket.
func TestTCPBetweenNodes(t *testing.T) {
	a, b := linkedPair(t)
	target := net.JoinHostPort(b.Address(), "8080")
	ln, err := b.ListenTCP(target)
	if err != nil {
		t.Fatalf("listen on %s: %v", target, err)
	}
	defer ln.Close()
	go bounce(ln)

	// The path between the nodes can take a moment to form.
	var conn net.Conn
	deadline := time.Now().Add(20 * time.Second)
	for {
		if conn, err = a.DialTCP(target); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("dial %s: %v", target, err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	defer conn.Close()

	const payload = "hello over yggdrasil"
	if _, err := conn.Write([]byte(payload)); err != nil {
		t.Fatalf("write to %s: %v", target, err)
	}
	received := make([]byte, len(payload))
	if err := conn.SetReadDeadline(time.Now().Add(60 * time.Second)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}
	if _, err := io.ReadFull(conn, received); err != nil {
		t.Fatalf("read back from %s: %v", target, err)
	}
	if string(received) != payload {
		t.Fatalf("read back %q, want %q", received, payload)
	}
}

// TestPeersKeepTheirOrder checks that Status lists the peers in the order they
// were added, even though the router reports them from a map.
func TestPeersKeepTheirOrder(t *testing.T) {
	n, err := New(Options{}, func(string, string) {})
	if err != nil {
		t.Fatalf("start node: %v", err)
	}
	t.Cleanup(func() { _ = n.Stop() })

	added := []string{"ws://127.0.0.1:3", "ws://127.0.0.1:1", "ws://127.0.0.1:2"}
	for _, uri := range added {
		if err := n.AddPeer(uri); err != nil {
			t.Fatalf("add peer %s: %v", uri, err)
		}
	}
	if got := peerURIs(n); !slices.Equal(got, added) {
		t.Fatalf("the peers are listed as %v, want the order they were added in: %v", got, added)
	}

	if err := n.RemovePeer(added[0]); err != nil {
		t.Fatalf("remove peer %s: %v", added[0], err)
	}
	added = append(added[1:], "ws://127.0.0.1:4")
	if err := n.AddPeer(added[2]); err != nil {
		t.Fatalf("add peer %s: %v", added[2], err)
	}
	if got := peerURIs(n); !slices.Equal(got, added) {
		t.Fatalf("the peers are listed as %v, want %v", got, added)
	}
}

func peerURIs(n *Node) []string {
	var uris []string
	for _, peer := range n.Status().Peers {
		uris = append(uris, peer.URI)
	}
	return uris
}

// TestStatusReportsLinkCost checks that a peer which is up is reported with
// the router's cost for it and with the address of the node behind it.
func TestStatusReportsLinkCost(t *testing.T) {
	a, b := linkedPair(t)
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		for _, peer := range a.Status().Peers {
			if peer.Up && peer.Cost > 0 && peer.Address == b.Address() {
				return
			}
		}
	}
	t.Fatalf("the linked peer is not reported with a cost and the address %s: %+v", b.Address(), a.Status().Peers)
}

// bounce answers every connection with the same bytes it receives.
func bounce(ln net.Listener) {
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

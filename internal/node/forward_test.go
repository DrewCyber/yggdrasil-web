package node

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// websocatStandin does what `websocat -b ws-l:… tcp-l:…` does: for every
// WebSocket connection it accepts one client on a local port and copies both
// ways between them.
type websocatStandin struct {
	url   string
	local net.Listener
	http  *httptest.Server
}

func newWebsocatStandin(t *testing.T) *websocatStandin {
	t.Helper()
	local, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen for local clients: %v", err)
	}
	s := &websocatStandin{local: local}
	s.http = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slot, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		client, err := local.Accept()
		if err != nil {
			slot.Close(websocket.StatusInternalError, "no local listener")
			return
		}
		conn := websocket.NetConn(r.Context(), slot, websocket.MessageBinary)
		go func() {
			_, _ = io.Copy(client, conn)
			client.Close()
		}()
		_, _ = io.Copy(conn, client)
		conn.Close()
	}))
	t.Cleanup(s.http.Close)
	t.Cleanup(func() { _ = local.Close() })
	s.url = "ws" + strings.TrimPrefix(s.http.URL, "http")
	return s
}

// roundTrip sends payload to a TCP address and reads the same bytes back.
func roundTrip(t *testing.T, address, payload string) {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatalf("dial %s: %v", address, err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte(payload)); err != nil {
		t.Fatalf("write to %s: %v", address, err)
	}
	received := make([]byte, len(payload))
	if err := conn.SetReadDeadline(time.Now().Add(60 * time.Second)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}
	if _, err := io.ReadFull(conn, received); err != nil {
		t.Fatalf("read back from %s: %v", address, err)
	}
	if string(received) != payload {
		t.Fatalf("read back %q, want %q", received, payload)
	}
}

// waitFor polls condition until it holds.
func waitFor(t *testing.T, condition func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("gave up waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestForwardBetweenNodes runs local clients through the forward to a service
// on another node, three in a row: each needs the next connection to
// websocat, which opens by itself after the client before it.
func TestForwardBetweenNodes(t *testing.T) {
	a, b := linkedPair(t)
	target := net.JoinHostPort(b.Address(), "8080")
	ln, err := b.ListenTCP(target)
	if err != nil {
		t.Fatalf("listen on %s: %v", target, err)
	}
	defer ln.Close()
	go bounce(ln)
	gateway := newWebsocatStandin(t)

	if err := a.StartForward(ForwardOptions{URL: gateway.url, Target: target}); err != nil {
		t.Fatalf("start forward: %v", err)
	}
	waitFor(t, func() bool { return a.ForwardState() != nil && a.ForwardState().State == ForwardWaiting }, "the connection to websocat")
	local := gateway.local.Addr().String()
	for i := 1; i <= 3; i++ {
		roundTrip(t, local, fmt.Sprintf("client %d over the forward", i))
	}

	waitFor(t, func() bool { return a.ForwardState() != nil && a.ForwardState().Sessions == 3 }, "the three clients to be counted")
	a.StopForward()
	if status := a.ForwardState(); status != nil {
		t.Fatalf("the forward is still reported after StopForward: %+v", status)
	}

	// The connection that waited for the fourth client could not be closed,
	// so websocat still pairs that client with it: the client is let go, and
	// the goroutine behind the forward ends.
	client, err := net.Dial("tcp", local)
	if err != nil {
		t.Fatalf("dial %s after StopForward: %v", local, err)
	}
	defer client.Close()
	if _, err := client.Write([]byte("too late")); err != nil {
		t.Fatalf("write after StopForward: %v", err)
	}
	if err := client.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("a client was served after StopForward")
	}
}

// TestForwardStoppedWhileServing checks that StopForward returns at once while
// a client is being served, by letting that client go.
func TestForwardStoppedWhileServing(t *testing.T) {
	a, b := linkedPair(t)
	target := net.JoinHostPort(b.Address(), "8080")
	ln, err := b.ListenTCP(target)
	if err != nil {
		t.Fatalf("listen on %s: %v", target, err)
	}
	defer ln.Close()
	go bounce(ln)
	gateway := newWebsocatStandin(t)
	if err := a.StartForward(ForwardOptions{URL: gateway.url, Target: target}); err != nil {
		t.Fatalf("start forward: %v", err)
	}
	waitFor(t, func() bool { return a.ForwardState() != nil && a.ForwardState().State == ForwardWaiting }, "the connection to websocat")

	client, err := net.Dial("tcp", gateway.local.Addr().String())
	if err != nil {
		t.Fatalf("dial the local port: %v", err)
	}
	defer client.Close()
	if _, err := client.Write([]byte("hello")); err != nil {
		t.Fatalf("write: %v", err)
	}
	waitFor(t, func() bool { return a.ForwardState() != nil && a.ForwardState().State == ForwardSession }, "the client to be served")

	stopped := make(chan struct{})
	go func() {
		a.StopForward()
		close(stopped)
	}()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("StopForward did not return while a client was served")
	}
}

// TestForwardWithoutWebsocat covers a websocat that is not running: the
// forward says so instead of failing, and works once websocat is there.
func TestForwardWithoutWebsocat(t *testing.T) {
	a, b := linkedPair(t)
	forward := ForwardOptions{Target: net.JoinHostPort(b.Address(), "80")}

	// A port nobody listens on.
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("find a free port: %v", err)
	}
	forward.URL = "ws://" + probe.Addr().String()
	_ = probe.Close()

	if err := a.StartForward(forward); err != nil {
		t.Fatalf("start forward: %v", err)
	}
	waitFor(t, func() bool { return a.ForwardState() != nil && a.ForwardState().State == ForwardRetrying }, "the unreachable websocat to be reported")

	gateway := newWebsocatStandin(t)
	forward.URL = gateway.url
	if err := a.StartForward(forward); err != nil {
		t.Fatalf("start forward again: %v", err)
	}
	waitFor(t, func() bool { return a.ForwardState() != nil && a.ForwardState().State == ForwardWaiting }, "the connection to websocat")
	a.StopForward()
}

func TestStartForwardRejectsBadOptions(t *testing.T) {
	a, _ := linkedPair(t)
	target := net.JoinHostPort(a.Address(), "80")
	for _, opts := range []ForwardOptions{
		{URL: "tcp://127.0.0.1:9002", Target: target},
		{URL: "", Target: target},
		{URL: "ws://127.0.0.1:9002", Target: "200:1234::1"},
	} {
		if err := a.StartForward(opts); err == nil {
			t.Errorf("forward %+v was accepted", opts)
		}
	}
}

package node

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// ForwardOptions configures StartForward.
type ForwardOptions struct {
	// URL is the WebSocket listener of the local websocat, ws://127.0.0.1:port.
	URL string
	// Target is the "[address]:port" on the Yggdrasil network that every
	// forwarded client is connected to.
	Target string
}

// Forward is the state of the forwarded port.
type Forward struct {
	URL      string `json:"url"`
	Target   string `json:"target"`
	State    string `json:"state"` // waiting, session or retrying
	Sessions int    `json:"sessions"`
}

// The states of Forward.State.
const (
	ForwardWaiting  = "waiting"  // connected to websocat, no client yet
	ForwardSession  = "session"  // copying for a client
	ForwardRetrying = "retrying" // websocat cannot be reached, trying again
)

// How the forward reaches for websocat again: at once after a client, shortly
// after a connection that closed without one, and with a backing-off pause for
// as long as websocat cannot be reached.
const (
	forwardReopen   = 200 * time.Millisecond
	forwardRetry    = 250 * time.Millisecond
	forwardRetryMax = 5 * time.Second
	forwardDial     = 10 * time.Second
)

// errUnreachable marks an attempt that could not reach websocat.
var errUnreachable = errors.New("websocat cannot be reached")

// forwardSession is the goroutine behind a forward.
//
// websocat does not read a connection until it has a client to pair it with,
// so it answers neither a ping nor a close on one that is still waiting. The
// node therefore never closes such a connection: it stays until a client
// comes for it, which is when websocat starts reading and a close goes
// through. A session waiting for a client thus outlives a stopped forward,
// until then. See parked.
type forwardSession struct {
	url string

	// The node's mu guards the three fields below.
	target  *net.TCPAddr // nil once the forward is stopped
	conn    net.Conn     // the connection to websocat, while one is open
	serving bool         // that connection is copying for a client

	stop         chan struct{} // closed to tell the goroutine to end
	released     chan struct{} // closed once the goroutine has exited or waits without a target
	stopOnce     sync.Once
	releasedOnce sync.Once
}

// parked reports whether the session holds a connection that waits for a
// client. websocat does not read it, so it cannot be closed: with a target it
// serves the client that comes, without one it lets that client go and ends.
// The node's mu is held.
func (s *forwardSession) parked() bool {
	return s.conn != nil && !s.serving
}

func (s *forwardSession) isStopped() bool {
	select {
	case <-s.stop:
		return true
	default:
		return false
	}
}

func (s *forwardSession) release() {
	s.releasedOnce.Do(func() { close(s.released) })
}

// pause waits for d, or returns false as soon as the session is stopped.
func (s *forwardSession) pause(d time.Duration) bool {
	select {
	case <-s.stop:
		return false
	case <-time.After(d):
		return true
	}
}

// StartForward forwards a local TCP port through the node. websocat listens on
// it and offers each local client to the node over a WebSocket:
//
//	websocat -b ws-l:127.0.0.1:9002 tcp-l:127.0.0.1:8081
//
// The node keeps one connection to that websocat open. When websocat has
// paired it with a client, which shows as the client's first bytes, the node
// connects to target and copies both ways until either side closes, then opens
// the next connection at once.
//
// websocat pairs one client at a time: another client that connects while one
// is served is refused. A service that speaks before the client does is never
// connected to, as nothing starts the connection but the client's bytes. Only
// one forward runs at a time; starting a new one replaces the previous one.
func (n *Node) StartForward(opts ForwardOptions) error {
	target, err := parseTCPAddress(opts.Target)
	if err != nil {
		return fmt.Errorf("target: %w", err)
	}
	u, err := url.Parse(opts.URL)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" {
		return fmt.Errorf("websocat address must look like ws://127.0.0.1:9002: %s", opts.URL)
	}
	url := u.String()

	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return errors.New("the node is stopped")
	}
	// A connection left waiting by a forward to the same websocat is taken
	// over: it already holds the local port.
	if s := n.forward; s != nil && s.url == url && s.parked() {
		s.target = target
		n.showForwardLocked(&Forward{URL: url, Target: target.String(), State: ForwardWaiting})
		n.mu.Unlock()
		return nil
	}
	s := n.stopForwardLocked()
	n.mu.Unlock()
	if s != nil {
		<-s.released
	}

	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return errors.New("the node is stopped")
	}
	s = &forwardSession{
		url:      url,
		target:   target,
		stop:     make(chan struct{}),
		released: make(chan struct{}),
	}
	n.forward = s
	n.showForwardLocked(&Forward{URL: url, Target: target.String(), State: ForwardRetrying})
	go n.forwardWorker(s)
	return nil
}

// StopForward ends the forward. A client being served is let go at once. The
// connection that waits for the next client stays open until one comes, as
// websocat cannot close it before; that client is then let go too.
func (n *Node) StopForward() {
	n.mu.Lock()
	s := n.stopForwardLocked()
	n.mu.Unlock()
	if s != nil {
		<-s.released
	}
}

// stopForwardLocked stops the forward and returns its session when the caller
// has to wait for it to let go of the node. One waiting for a client does not
// have to: it stays behind, with no target, and touches the node no more.
func (n *Node) stopForwardLocked() *forwardSession {
	s := n.forward
	if s == nil {
		return nil
	}
	s.target = nil
	n.showForwardLocked(nil)
	if s.parked() {
		return nil
	}
	s.stopOnce.Do(func() { close(s.stop) })
	n.forward = nil
	if s.conn != nil {
		// Ends the client being served: websocat reads this connection, so
		// the close goes through. Off the lock, as the close waits for it.
		go s.conn.Close()
	}
	return s
}

// showForwardLocked makes the forward shown by ForwardState. The node's mu is
// held; it covers stateMu.
func (n *Node) showForwardLocked(forward *Forward) {
	n.stateMu.Lock()
	defer n.stateMu.Unlock()
	n.forwardState = forward
}

func (n *Node) forwardWorker(s *forwardSession) {
	defer func() {
		n.mu.Lock()
		s.conn = nil
		if n.forward == s {
			n.forward = nil
		}
		n.mu.Unlock()
		s.release()
	}()

	retry := forwardRetry
	for !s.isStopped() {
		conn, err := dialSlot(s.url)
		if err != nil {
			if s.isStopped() {
				return
			}
			if n.setForwardState(ForwardRetrying) != ForwardRetrying {
				n.logf("error", "forward: websocat cannot be reached at %s, retrying", s.url)
			}
			if !s.pause(retry) {
				return
			}
			retry = min(2*retry, forwardRetryMax)
			continue
		}
		retry = forwardRetry
		n.mu.Lock()
		s.conn = conn
		target := s.target
		n.mu.Unlock()
		if s.isStopped() {
			// Stopped while the connection was being opened. websocat has not
			// read it yet, so it stays until a client comes for it.
			s.release()
		} else if n.setForwardState(ForwardWaiting) == ForwardRetrying {
			n.logf("info", "forward: waiting for a client on %s, each goes to %s", s.url, target)
		}

		client, _ := n.forwardClient(s, conn)
		n.mu.Lock()
		s.conn = nil
		stopped := s.target == nil
		n.mu.Unlock()
		_ = conn.Close()
		if stopped {
			return
		}
		var reopen time.Duration
		if !client {
			reopen = forwardReopen
		}
		if !s.pause(reopen) {
			return
		}
	}
}

// dialSlot opens the next connection to websocat. It is never closed through
// a context: in the browser that waits for websocat to answer the close,
// which it does not do until it has a client for the connection.
func dialSlot(url string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), forwardDial)
	defer cancel()
	wsconn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: dial %s: %w", errUnreachable, url, err)
	}
	return websocket.NetConn(context.Background(), wsconn, websocket.MessageBinary), nil
}

// forwardClient waits for the client websocat pairs the connection with and
// serves it, unless the forward has been stopped by then. It reports whether
// a client arrived.
func (n *Node) forwardClient(s *forwardSession, conn net.Conn) (bool, error) {
	fromClient := bufio.NewReader(conn)
	// Nobody is paired with this connection until the client's first bytes
	// arrive, so the target is left alone until then.
	if _, err := fromClient.Peek(1); err != nil {
		return false, fmt.Errorf("wait for a client: %w", err)
	}
	n.mu.Lock()
	target := s.target
	s.serving = true
	n.mu.Unlock()
	defer func() {
		n.mu.Lock()
		s.serving = false
		n.mu.Unlock()
	}()

	if target == nil {
		n.logf("info", "forward: letting a client go, the forward is stopped")
		return true, nil
	}
	n.setForwardState(ForwardSession)
	remote, err := n.stack.DialTCP(target)
	if err != nil {
		n.logf("error", "forward: connect to %s: %v", target, err)
		return true, err
	}
	defer remote.Close()
	start := time.Now()
	sent := make(chan int64, 1)
	go func() {
		// Closing remote from here ends the copy below once the client is gone.
		n, _ := io.Copy(remote, fromClient)
		remote.Close()
		sent <- n
	}()
	received, _ := io.Copy(conn, remote)
	up := <-sent
	n.stateMu.Lock()
	if n.forwardState != nil {
		n.forwardState.Sessions++
	}
	n.stateMu.Unlock()
	n.logf("info", "forward: client finished after %s: %s sent, %s received",
		time.Since(start).Round(time.Millisecond), size(up), size(received))
	return true, nil
}

// ForwardState returns the state of the forwarded port, or nil if none runs.
func (n *Node) ForwardState() *Forward {
	n.stateMu.Lock()
	defer n.stateMu.Unlock()
	if n.forwardState == nil {
		return nil
	}
	state := *n.forwardState
	return &state
}

// setForwardState records the state of the forward and returns the one before.
func (n *Node) setForwardState(state string) string {
	n.stateMu.Lock()
	defer n.stateMu.Unlock()
	if n.forwardState == nil {
		return ""
	}
	previous := n.forwardState.State
	n.forwardState.State = state
	return previous
}

// size formats a byte count for the log.
func size(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d B", n)
}

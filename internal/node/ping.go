package node

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/yggdrasil-network/yggstack/src/netstack"
)

// PingOptions tunes one ping session. Zero values mean four probes, two
// seconds per reply, one second between probes.
type PingOptions struct {
	// Count is the number of probes; zero pings until StopPing.
	Count int
	// Timeout bounds the wait for each reply.
	Timeout time.Duration
	// Interval is the pause between probes.
	Interval time.Duration
}

// PingEvent is the result of one probe (Seq > 0) or the end of the session
// (Done, always the last event). Err is "timeout" for an unanswered probe.
type PingEvent struct {
	Seq    int     `json:"seq,omitempty"`
	RTTMs  float64 `json:"rttMs,omitempty"`
	Err    string  `json:"err,omitempty"`
	Done   bool    `json:"done,omitempty"`
	Reason string  `json:"reason,omitempty"` // completed, stopped or error
}

// PingSummary counts the probes of one session; Reason is that of its last
// event. The round trip times cover the answered probes only.
type PingSummary struct {
	Reason   string  `json:"reason"` // completed, stopped or error
	Sent     int     `json:"sent"`
	Received int     `json:"received"`
	LossPct  float64 `json:"lossPct"`
	MinMs    float64 `json:"minMs"`
	AvgMs    float64 `json:"avgMs"`
	MaxMs    float64 `json:"maxMs"`
}

// Add folds an event into the summary.
func (s *PingSummary) Add(event PingEvent) {
	if event.Done {
		s.Reason = event.Reason
		return
	}
	s.Sent++
	if event.Err == "" {
		rtt := event.RTTMs
		if s.Received == 0 || rtt < s.MinMs {
			s.MinMs = rtt
		}
		if rtt > s.MaxMs {
			s.MaxMs = rtt
		}
		s.AvgMs += (rtt - s.AvgMs) / float64(s.Received+1)
		s.Received++
	}
	s.LossPct = 100 * float64(s.Sent-s.Received) / float64(s.Sent)
}

// pingSession is a running session.
type pingSession struct {
	cancel context.CancelFunc
	done   sync.WaitGroup
}

// StartPing sends ICMPv6 echo requests to address, a Yggdrasil IPv6 literal,
// and reports every probe and the end of the session through onEvent. The
// first probe to a destination the node has not talked to yet is usually lost
// to the overlay's path lookup and shows up as a timeout.
//
// Only one session runs at a time: starting a new one ends the previous one
// first. onEvent is called from the session's goroutine and must neither
// block nor call StartPing, StopPing or Stop, which wait for that goroutine.
func (n *Node) StartPing(address string, opts PingOptions, onEvent func(PingEvent)) error {
	ip := net.ParseIP(strings.Trim(strings.TrimSpace(address), "[]"))
	if ip == nil || !netstack.IsYggAddress(ip) {
		return fmt.Errorf("not a Yggdrasil address: %s", address)
	}
	if opts.Count < 0 {
		opts.Count = 0
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 2 * time.Second
	}
	if opts.Interval <= 0 {
		opts.Interval = time.Second
	}

	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return errors.New("the node is stopped")
	}
	n.stopPingLocked()
	ctx, cancel := context.WithCancel(context.Background())
	session := &pingSession{cancel: cancel}
	session.done.Add(1)
	n.ping = session
	go func() {
		defer session.done.Done()
		n.stack.RunPing(ctx, ip, opts.Count, opts.Timeout, opts.Interval, func(ev netstack.PingEvent) {
			event := PingEvent{Seq: ev.Seq, Done: ev.Done, Reason: ev.Reason}
			switch {
			case ev.Err == nil:
				event.RTTMs = float64(ev.RTT.Microseconds()) / 1000
			case errors.Is(ev.Err, netstack.ErrPingTimeout):
				event.Err = "timeout"
			default:
				event.Err = ev.Err.Error()
			}
			onEvent(event)
		})
	}()
	return nil
}

// StopPing ends the running ping session, if any, and returns once its last
// event has been delivered.
func (n *Node) StopPing() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.stopPingLocked()
}

// stopPingLocked ends the running session and joins it, so that no event
// follows and the stack can be closed.
func (n *Node) stopPingLocked() {
	if n.ping == nil {
		return
	}
	n.ping.cancel()
	n.ping.done.Wait()
	n.ping = nil
}

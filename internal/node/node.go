// Package node runs a Yggdrasil router with a userspace TCP/UDP stack on top
// of its IPv6 address instead of a TUN device, and fetches pages from servers
// on the network through it. It has no platform-specific parts: the browser
// entry point and the native tests both build on it.
package node

import (
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/yggdrasil-network/yggdrasil-go/src/address"
	"github.com/yggdrasil-network/yggdrasil-go/src/core"
	"github.com/yggdrasil-network/yggstack/src/netstack"
)

// Log receives one formatted log line per call.
type Log func(level, line string)

// Options configures New.
type Options struct {
	// PrivateKey is the identity of the node. One is generated when it is empty.
	PrivateKey ed25519.PrivateKey
	// Peers are peering URIs the node keeps a link to, redialling on failure.
	Peers []string
	// Listen are listener URIs. Browsers cannot listen, so only the native
	// tests use this.
	Listen []string
	// DNS are the servers that resolve names on the network, each an address
	// with an optional port. DefaultDNS serves when there are none.
	DNS []string
	// NodeInfo is published to other nodes on request.
	NodeInfo map[string]any
}

// Node is a running router together with its userspace network stack.
type Node struct {
	core  *core.Core
	stack *netstack.YggdrasilNetstack
	key   ed25519.PrivateKey
	start time.Time
	log   Log

	// dns resolves names on the network, and http reaches servers on it,
	// both through the stack.
	dns  *nameServer
	http *http.Client

	// mu guards closed, peerOrder, ping and forward, and keeps Stop from
	// racing StartPing and StartForward: nothing may start on a stack that is
	// being closed.
	mu        sync.Mutex
	closed    bool
	stopped   chan struct{} // closed once Stop has finished
	peerOrder []string      // the peers, in the order they were added
	ping      *pingSession
	forward   *forwardSession

	// stateMu guards forwardState, which the forward changes while Status
	// reads it.
	stateMu      sync.Mutex
	forwardState *Forward
}

// New starts a node. Call Stop to shut it down.
func New(opts Options, logFn Log) (*Node, error) {
	key := opts.PrivateKey
	if len(key) == 0 {
		var err error
		if key, err = generateKey(); err != nil {
			return nil, fmt.Errorf("generate identity: %w", err)
		}
	}
	if len(key) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("private key must be %d bytes, got %d", ed25519.PrivateKeySize, len(key))
	}
	cert, err := selfSignedCertificate(key)
	if err != nil {
		return nil, fmt.Errorf("create certificate: %w", err)
	}

	lg := newLogger(logFn)
	// yggstack's netstack reports dropped packets through the standard logger.
	log.SetFlags(0)
	log.SetOutput(lg.writer("error"))

	coreOpts := []core.SetupOption{core.NodeInfo(opts.NodeInfo)}
	for _, uri := range opts.Listen {
		coreOpts = append(coreOpts, core.ListenAddress(uri))
	}
	var peerOrder []string
	for _, uri := range opts.Peers {
		coreOpts = append(coreOpts, core.Peer{URI: uri})
		if u, err := url.Parse(uri); err == nil {
			peerOrder = append(peerOrder, u.String())
		}
	}
	c, err := core.New(cert, lg, coreOpts...)
	if err != nil {
		return nil, fmt.Errorf("start router: %w", err)
	}
	stack, err := netstack.CreateYggdrasilNetstack(c)
	if err != nil {
		c.Stop()
		return nil, fmt.Errorf("create network stack: %w", err)
	}
	dns, err := newNameServer(opts.DNS, func(addr *net.UDPAddr) (net.Conn, error) { return stack.DialUDP(addr) })
	if err != nil {
		stack.Close()
		return nil, fmt.Errorf("DNS servers: %w", err)
	}
	n := &Node{
		core:      c,
		stack:     stack,
		key:       key,
		start:     time.Now(),
		log:       logFn,
		stopped:   make(chan struct{}),
		peerOrder: peerOrder,
		dns:       dns,
	}
	n.http = newHTTPClient(n.dialYgg)
	return n, nil
}

// Identity describes the keys of the node and the addresses derived from them.
type Identity struct {
	PrivateKey string `json:"privateKey"` // hex encoded
	PublicKey  string `json:"publicKey"`  // hex encoded
	Address    string `json:"address"`    // Yggdrasil IPv6 address
	Subnet     string `json:"subnet"`     // routed IPv6 /64
}

func (n *Node) Identity() Identity {
	return Identity{
		PrivateKey: hex.EncodeToString(n.key),
		PublicKey:  hex.EncodeToString(n.key.Public().(ed25519.PublicKey)),
		Address:    n.Address(),
		Subnet:     n.Subnet(),
	}
}

// Address returns the Yggdrasil IPv6 address of the node.
func (n *Node) Address() string {
	return n.core.Address().String()
}

// Subnet returns the routed IPv6 /64 of the node.
func (n *Node) Subnet() string {
	subnet := n.core.Subnet()
	return subnet.String()
}

// Peer is the state of one configured peering.
type Peer struct {
	URI       string   `json:"uri"`
	Up        bool     `json:"up"`
	Inbound   bool     `json:"inbound"`
	PublicKey string   `json:"publicKey,omitempty"`
	Address   string   `json:"address,omitempty"` // Yggdrasil address of the peer node
	Coords    []uint64 `json:"coords,omitempty"`
	Cost      uint64   `json:"cost"` // the router's metric for the link, 0 while it is down
	RXBytes   uint64   `json:"rxBytes"`
	TXBytes   uint64   `json:"txBytes"`
	LatencyMS float64  `json:"latencyMs"`
	Uptime    string   `json:"uptime,omitempty"`
	LastError string   `json:"lastError,omitempty"`
}

// Status is a point-in-time view of the node for display and diagnostics.
type Status struct {
	Running        bool     `json:"running"`
	Address        string   `json:"address,omitempty"`
	Subnet         string   `json:"subnet,omitempty"`
	PublicKey      string   `json:"publicKey,omitempty"`
	Uptime         string   `json:"uptime,omitempty"`
	Peers          []Peer   `json:"peers"`
	Sessions       int      `json:"sessions"`
	Paths          int      `json:"paths"`
	RoutingEntries uint64   `json:"routingEntries"`
	Forward        *Forward `json:"forward,omitempty"` // the forwarded port, if one runs
}

func (n *Node) Status() Status {
	self := n.core.GetSelf()
	n.mu.Lock()
	added := slices.Clone(n.peerOrder)
	n.mu.Unlock()
	status := Status{
		Running:        true,
		Address:        n.Address(),
		Subnet:         n.Subnet(),
		PublicKey:      hex.EncodeToString(n.key.Public().(ed25519.PublicKey)),
		Uptime:         time.Since(n.start).Round(time.Second).String(),
		Peers:          []Peer{},
		Sessions:       len(n.core.GetSessions()),
		Paths:          len(n.core.GetPaths()),
		RoutingEntries: self.RoutingEntries,
	}
	for _, p := range n.core.GetPeers() {
		peer := Peer{
			URI:       p.URI,
			Up:        p.Up,
			Inbound:   p.Inbound,
			PublicKey: hex.EncodeToString(p.Key),
			Coords:    p.Coords,
			Cost:      p.Cost,
			RXBytes:   p.RXBytes,
			TXBytes:   p.TXBytes,
			LatencyMS: float64(p.Latency.Microseconds()) / 1000,
		}
		if len(p.Key) == ed25519.PublicKeySize {
			addr := address.AddrForKey(ed25519.PublicKey(p.Key))
			peer.Address = net.IP(addr[:]).String()
		}
		if p.Up {
			peer.Uptime = p.Uptime.Round(time.Second).String()
		}
		if p.LastError != nil {
			peer.LastError = p.LastError.Error()
		}
		status.Peers = append(status.Peers, peer)
	}
	orderPeers(status.Peers, added)
	status.Forward = n.ForwardState()
	return status
}

// orderPeers sorts the peers into the order they were added. The router reports
// them from a map, in another order on every call; one it was not told of keeps
// its relative place at the end.
func orderPeers(peers []Peer, added []string) {
	rank := make(map[string]int, len(added))
	for i, uri := range added {
		rank[uri] = i
	}
	position := func(uri string) int {
		if i, ok := rank[uri]; ok {
			return i
		}
		return len(added)
	}
	slices.SortStableFunc(peers, func(a, b Peer) int { return position(a.URI) - position(b.URI) })
}

// AddPeer adds a persistent peer; it is redialled whenever the link drops.
func (n *Node) AddPeer(uri string) error {
	u, err := url.Parse(uri)
	if err != nil {
		return fmt.Errorf("invalid peer URI: %w", err)
	}
	if err := n.core.AddPeer(u, ""); err != nil {
		return err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if !slices.Contains(n.peerOrder, u.String()) {
		n.peerOrder = append(n.peerOrder, u.String())
	}
	return nil
}

// peerGoneWait bounds how long RemovePeer waits for the router to let a removed
// peer go.
const peerGoneWait = 5 * time.Second

// RemovePeer removes a peer from the list of persistent peers. It returns once
// the router has let the peer go, which takes it a moment, and no longer than
// peerGoneWait: a dial that is slow to give up holds the peer a while longer.
func (n *Node) RemovePeer(uri string) error {
	u, err := url.Parse(uri)
	if err != nil {
		return fmt.Errorf("invalid peer URI: %w", err)
	}
	if err := n.core.RemovePeer(u, ""); err != nil {
		return err
	}
	// The router goes on reporting the peer until the goroutine dialling it
	// gives up. Until then it keeps its place, and leaves the list from there
	// rather than from the end, where a peer the node was not told of goes.
	uri = u.String()
	deadline := time.Now().Add(peerGoneWait)
	for n.hasPeer(uri) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.peerOrder = slices.DeleteFunc(n.peerOrder, func(added string) bool { return added == uri })
	return nil
}

// hasPeer reports whether the router still lists the peer.
func (n *Node) hasPeer(uri string) bool {
	for _, p := range n.core.GetPeers() {
		if p.URI == uri {
			return true
		}
	}
	return false
}

// DialTCP connects to address, which must be an "[ipv6]:port" literal:
// nothing in this stack resolves names.
func (n *Node) DialTCP(address string) (net.Conn, error) {
	addr, err := parseTCPAddress(address)
	if err != nil {
		return nil, err
	}
	return n.stack.DialTCP(addr)
}

// ListenTCP accepts connections to address on the node's Yggdrasil address.
func (n *Node) ListenTCP(address string) (net.Listener, error) {
	addr, err := parseTCPAddress(address)
	if err != nil {
		return nil, err
	}
	return n.stack.ListenTCP(addr)
}

// Stop ends a ping session if one runs and the forward, then closes the network
// stack and the router. It is safe to call twice: the second call waits for
// the first to finish.
func (n *Node) Stop() error {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		<-n.stopped
		return nil
	}
	n.closed = true
	n.stopPingLocked()
	forward := n.stopForwardLocked()
	n.mu.Unlock()

	// A forward may still be letting a client go through the stack.
	if forward != nil {
		<-forward.released
	}
	n.http.CloseIdleConnections()
	n.stack.Close()
	n.core.Stop()
	close(n.stopped)
	return nil
}

// logf reports through the logger given to New, if any.
func (n *Node) logf(level, format string, args ...any) {
	if n.log != nil {
		n.log(level, fmt.Sprintf(format, args...))
	}
}

func parseTCPAddress(address string) (*net.TCPAddr, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("address must look like [200:…]:8080: %w", err)
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return nil, errors.New("address must be an IP literal, names are not resolved")
	}
	p, err := net.LookupPort("tcp", port)
	if err != nil {
		return nil, fmt.Errorf("invalid port %q", port)
	}
	return &net.TCPAddr{IP: ip, Port: p}, nil
}

// DecodeKey parses the hex form returned by Identity. An empty string yields a
// nil key, which makes New generate a new identity.
func DecodeKey(s string) (ed25519.PrivateKey, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	raw, err := hex.DecodeString(s)
	if err != nil {
		return nil, fmt.Errorf("private key must be hex encoded: %w", err)
	}
	if len(raw) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("private key must be %d bytes, got %d", ed25519.PrivateKeySize, len(raw))
	}
	return ed25519.PrivateKey(raw), nil
}

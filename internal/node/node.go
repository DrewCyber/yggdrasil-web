// Package node runs a Yggdrasil router with a userspace TCP/UDP stack on top
// of its IPv6 address instead of a TUN device. It has no platform-specific
// parts: the browser entry point and the native test peer both build on it.
package node

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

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
	// Listen are listener URIs. Browsers cannot listen, so this is for the
	// native test peer only.
	Listen []string
	// NodeInfo is published to other nodes on request.
	NodeInfo map[string]any
}

// Node is a running router together with its userspace network stack.
type Node struct {
	core  *core.Core
	stack *netstack.YggdrasilNetstack
	key   ed25519.PrivateKey
	start time.Time

	mu     sync.Mutex
	closed bool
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
	for _, uri := range opts.Peers {
		coreOpts = append(coreOpts, core.Peer{URI: uri})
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
	return &Node{core: c, stack: stack, key: key, start: time.Now()}, nil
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
	Coords    []uint64 `json:"coords,omitempty"`
	RXBytes   uint64   `json:"rxBytes"`
	TXBytes   uint64   `json:"txBytes"`
	LatencyMS float64  `json:"latencyMs"`
	Uptime    string   `json:"uptime,omitempty"`
	LastError string   `json:"lastError,omitempty"`
}

// Status is a point-in-time view of the node for display and diagnostics.
type Status struct {
	Running        bool   `json:"running"`
	Address        string `json:"address,omitempty"`
	Subnet         string `json:"subnet,omitempty"`
	PublicKey      string `json:"publicKey,omitempty"`
	Uptime         string `json:"uptime,omitempty"`
	Peers          []Peer `json:"peers"`
	Sessions       int    `json:"sessions"`
	Paths          int    `json:"paths"`
	RoutingEntries uint64 `json:"routingEntries"`
}

func (n *Node) Status() Status {
	self := n.core.GetSelf()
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
			RXBytes:   p.RXBytes,
			TXBytes:   p.TXBytes,
			LatencyMS: float64(p.Latency.Microseconds()) / 1000,
		}
		if p.Up {
			peer.Uptime = p.Uptime.Round(time.Second).String()
		}
		if p.LastError != nil {
			peer.LastError = p.LastError.Error()
		}
		status.Peers = append(status.Peers, peer)
	}
	return status
}

// AddPeer adds a persistent peer; it is redialled whenever the link drops.
func (n *Node) AddPeer(uri string) error {
	u, err := url.Parse(uri)
	if err != nil {
		return fmt.Errorf("invalid peer URI: %w", err)
	}
	return n.core.AddPeer(u, "")
}

// RemovePeer removes a peer from the list of persistent peers.
func (n *Node) RemovePeer(uri string) error {
	u, err := url.Parse(uri)
	if err != nil {
		return fmt.Errorf("invalid peer URI: %w", err)
	}
	return n.core.RemovePeer(u, "")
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

// Echo connects to address, sends payload and waits for the same bytes back.
// It is a diagnostic: it proves TCP end-to-end over Yggdrasil.
func (n *Node) Echo(ctx context.Context, address, payload string) (time.Duration, error) {
	if _, err := parseTCPAddress(address); err != nil {
		return 0, err
	}
	start := time.Now()
	conn, err := n.stack.DialContext(ctx, "tcp", address)
	if err != nil {
		return 0, fmt.Errorf("dial: %w", err)
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	if _, err := io.WriteString(conn, payload); err != nil {
		return 0, fmt.Errorf("send: %w", err)
	}
	reply := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, reply); err != nil {
		return 0, fmt.Errorf("receive: %w", err)
	}
	if string(reply) != payload {
		return 0, fmt.Errorf("reply mismatch: %q", reply)
	}
	return time.Since(start), nil
}

// Stop closes the network stack and the router. It is safe to call twice.
func (n *Node) Stop() error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return nil
	}
	n.closed = true
	n.stack.Close()
	n.core.Stop()
	return nil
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

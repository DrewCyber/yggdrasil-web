package node

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/yggdrasil-network/yggdrasil-go/src/address"
	"golang.org/x/net/dns/dnsmessage"
)

// DefaultDNS are resolvers of the network's own names, tried in order.
var DefaultDNS = []string{"308:62:45:62::", "308:25:40:bd::"}

const (
	dnsAttempt   = 2 * time.Second // how long a question waits for its answer
	dnsTries     = 3               // questions sent to a server before it counts as silent
	dnsRemember  = 5 * time.Minute // how long an answer is kept, at most
	fetchTimeout = 60 * time.Second
	fetchBodyMax = 32 << 20
	dialStarts   = 2 // connections tried to an address the node has no session with
)

// dialTimeout is how long the first packets to an address wait for a route to
// it. A variable for the tests, which make it short.
var dialTimeout = 15 * time.Second

var (
	errNotHTTP      = errors.New("only http:// addresses work for now")
	errNotOnNetwork = errors.New("is not on the Yggdrasil network")
	errNameUnknown  = errors.New("the network does not know the name")
	errNoWay        = errors.New("the network did not find the way to the server in time; a first request to a site is sometimes so: try again")
)

// HTTPRequest is one request to a server on the network.
type HTTPRequest struct {
	Method  string            `json:"method"` // GET when empty
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers"`
	Body    []byte            `json:"body"`
}

// HTTPResponse is the server's answer. A redirect comes back as the server
// sent it, its Location made absolute: where it leads is for the caller to
// decide.
type HTTPResponse struct {
	Status     int               `json:"status"`
	StatusText string            `json:"statusText"`
	URL        string            `json:"url"`
	Headers    map[string]string `json:"headers"`
	Body       []byte            `json:"body"`
}

// Fetch performs one request to a server on the network. Names are resolved
// on the network itself, and only addresses on it are reached.
func (n *Node) Fetch(req HTTPRequest) (HTTPResponse, error) {
	n.mu.Lock()
	closed := n.closed
	n.mu.Unlock()
	if closed {
		return HTTPResponse{}, errors.New("the node is stopped")
	}

	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}
	u, err := url.Parse(strings.TrimSpace(req.URL))
	if err != nil {
		return HTTPResponse{}, fmt.Errorf("invalid address: %w", err)
	}
	switch {
	case u.Scheme != "http":
		return HTTPResponse{}, errNotHTTP
	case u.Host == "" || u.User != nil:
		return HTTPResponse{}, errors.New("invalid address")
	}

	ctx, cancel := context.WithTimeout(context.Background(), fetchTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(req.Body))
	if err != nil {
		return HTTPResponse{}, fmt.Errorf("invalid request: %w", err)
	}
	for name, value := range req.Headers {
		request.Header.Set(name, value)
	}
	response, err := n.http.Do(request)
	if err != nil {
		return HTTPResponse{}, describeFetchError(err)
	}
	// A redirect may point anywhere, also relatively to where it came from.
	if location, err := response.Location(); err == nil {
		response.Header.Set("Location", location.String())
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, fetchBodyMax+1))
	response.Body.Close()
	if err != nil {
		return HTTPResponse{}, describeFetchError(err)
	}
	if len(body) > fetchBodyMax {
		return HTTPResponse{}, fmt.Errorf("the page is larger than %d MB", fetchBodyMax>>20)
	}

	out := HTTPResponse{
		Status:     response.StatusCode,
		StatusText: strings.TrimSpace(strings.TrimPrefix(response.Status, fmt.Sprint(response.StatusCode))),
		URL:        u.String(),
		Headers:    map[string]string{},
		Body:       body,
	}
	for name, values := range response.Header {
		out.Headers[strings.ToLower(name)] = strings.Join(values, ", ")
	}
	return out, nil
}

// describeFetchError says what went wrong in terms of the network.
func describeFetchError(err error) error {
	var dnsErr *net.DNSError
	var urlErr *url.Error
	var netErr net.Error
	if errors.As(err, &dnsErr) {
		return &net.DNSError{Err: "was not found on the network", Name: dnsErr.Name, IsNotFound: true}
	}
	if errors.As(err, &urlErr) {
		err = urlErr.Err
	}
	switch {
	case errors.Is(err, errNotOnNetwork), errors.Is(err, errNoWay):
		return err
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, os.ErrDeadlineExceeded):
		return errors.New("the server did not answer in time")
	case errors.As(err, &netErr) && netErr.Timeout():
		return errors.New("the server did not answer in time")
	}
	return fmt.Errorf("could not reach the server: %w", err)
}

// dialYgg connects to an address on the network through the stack. A name is
// resolved on the network itself, and only an address on it is dialled.
func (n *Node) dialYgg(ctx context.Context, _, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	var addresses []net.IP
	if ip := net.ParseIP(host); ip != nil {
		addresses = []net.IP{ip}
	} else if addresses, err = n.dns.lookup(ctx, host); err != nil {
		var dnsErr *net.DNSError
		if errors.As(err, &dnsErr) {
			return nil, err
		}
		return nil, fmt.Errorf("the network's DNS servers did not answer: %w", err)
	}
	var onNetwork []net.IP
	for _, ip := range addresses {
		if isOnNetwork(ip) {
			onNetwork = append(onNetwork, ip)
		}
	}
	if len(onNetwork) == 0 {
		return nil, fmt.Errorf("%s %w", host, errNotOnNetwork)
	}
	var errs []error
	// The router asks for the way to an address as the first packets to it
	// come, and a new connection brings them anew. A first request to a site
	// now and then finds no way in the time of one connection and finds it in
	// the next's, so a start that found none gets another.
	for range dialStarts {
		conn, failed := n.dialEach(ctx, onNetwork, port)
		if conn != nil {
			return conn, nil
		}
		errs = append(errs, failed...)
		if !n.noWay(onNetwork, failed) {
			return nil, errors.Join(errs...)
		}
	}
	return nil, errNoWay
}

// dialEach connects to the first of the addresses that answers, each within
// dialTimeout, and tells what became of the attempts.
func (n *Node) dialEach(ctx context.Context, addresses []net.IP, port string) (net.Conn, []error) {
	var errs []error
	for _, ip := range addresses {
		ctx, cancel := context.WithTimeout(ctx, dialTimeout)
		conn, err := n.stack.DialContext(ctx, "tcp", net.JoinHostPort(ip.String(), port))
		cancel()
		if err == nil {
			return conn, errs
		}
		errs = append(errs, err)
	}
	return nil, errs
}

// noWay reports whether no way to the addresses was found: every attempt to
// reach them ran out of its time, and no session with the node at any of them
// began.
func (n *Node) noWay(addresses []net.IP, errs []error) bool {
	for _, err := range errs {
		if !errors.Is(err, context.DeadlineExceeded) {
			return false
		}
	}
	for _, session := range n.core.GetSessions() {
		at := address.AddrForKey(session.Key)
		for _, ip := range addresses {
			if ip.Equal(net.IP(at[:])) {
				return false
			}
		}
	}
	return true
}

// Resolve returns the addresses of a name as the network's own DNS servers
// know it; a literal address stands for itself. Only addresses on the network
// come back: a name which has none is not on it.
func (n *Node) Resolve(name string) ([]string, error) {
	n.mu.Lock()
	closed := n.closed
	n.mu.Unlock()
	if closed {
		return nil, errors.New("the node is stopped")
	}
	name = strings.TrimSuffix(strings.Trim(strings.TrimSpace(name), "[]"), ".")
	if name == "" {
		return nil, errors.New("a name is required")
	}
	if ip := net.ParseIP(name); ip != nil {
		if !isOnNetwork(ip) {
			return nil, fmt.Errorf("%s %w", name, errNotOnNetwork)
		}
		return []string{ip.String()}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), fetchTimeout)
	defer cancel()
	addresses, err := n.dns.lookup(ctx, name)
	if err != nil {
		return nil, describeFetchError(err)
	}
	var found []string
	for _, ip := range addresses {
		if isOnNetwork(ip) {
			found = append(found, ip.String())
		}
	}
	if len(found) == 0 {
		return nil, fmt.Errorf("%s %w", name, errNotOnNetwork)
	}
	return found, nil
}

// isOnNetwork reports whether ip is an address of the Yggdrasil network,
// 200::/7: the first byte is 0x02 or 0x03.
func isOnNetwork(ip net.IP) bool {
	ip = ip.To16()
	return ip != nil && ip[0]&0xfe == 0x02
}

// newHTTPClient returns a client whose connections all come from dial. A
// redirect is left to the caller, and an answer comes whole: the client waits
// for it within fetchTimeout.
func newHTTPClient(dial func(ctx context.Context, network, address string) (net.Conn, error)) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext:           dial,
			MaxIdleConns:          8,
			IdleConnTimeout:       30 * time.Second,
			ResponseHeaderTimeout: fetchTimeout,
			TLSHandshakeTimeout:   10 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       fetchTimeout,
	}
}

// nameServer resolves names through DNS servers on the network, and keeps the
// answers for as long as they hold.
type nameServer struct {
	servers []*net.UDPAddr
	dial    func(*net.UDPAddr) (net.Conn, error)

	mu    sync.Mutex
	cache map[string]cachedAddresses
}

type cachedAddresses struct {
	ips   []net.IP
	until time.Time
}

// newNameServer parses servers, which are addresses on the network with an
// optional port, and resolves through dial. DefaultDNS serves when there are
// none.
func newNameServer(servers []string, dial func(*net.UDPAddr) (net.Conn, error)) (*nameServer, error) {
	if len(servers) == 0 {
		servers = DefaultDNS
	}
	ns := &nameServer{dial: dial, cache: map[string]cachedAddresses{}}
	for _, server := range servers {
		host, port := server, "53"
		if h, p, err := net.SplitHostPort(server); err == nil {
			host, port = h, p
		}
		ip := net.ParseIP(host)
		if ip == nil || !isOnNetwork(ip) {
			return nil, fmt.Errorf("DNS server %q %w", server, errNotOnNetwork)
		}
		p, err := net.LookupPort("udp", port)
		if err != nil {
			return nil, fmt.Errorf("DNS server %q: %w", server, err)
		}
		ns.servers = append(ns.servers, &net.UDPAddr{IP: ip, Port: p})
	}
	return ns, nil
}

// lookup returns the addresses of a name that is not a literal.
func (s *nameServer) lookup(ctx context.Context, name string) ([]net.IP, error) {
	key := strings.TrimSuffix(name, ".")
	s.mu.Lock()
	cached, ok := s.cache[key]
	s.mu.Unlock()
	if ok && time.Now().Before(cached.until) {
		return cached.ips, nil
	}
	addresses, ttl, err := s.resolve(ctx, key)
	if errors.Is(err, errNameUnknown) {
		err = &net.DNSError{Err: "no such host", Name: key, IsNotFound: true}
	}
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.cache[key] = cachedAddresses{ips: addresses, until: time.Now().Add(min(ttl, dnsRemember))}
	s.mu.Unlock()
	return addresses, nil
}

// resolve asks the servers in turn, following a CNAME a few levels deep.
func (s *nameServer) resolve(ctx context.Context, name string) ([]net.IP, time.Duration, error) {
	seen := map[string]bool{}
	for range 4 {
		addresses, cname, ttl, err := s.askAround(ctx, name)
		if err != nil {
			return nil, 0, err
		}
		if len(addresses) > 0 {
			return addresses, ttl, nil
		}
		if cname == "" || seen[cname] {
			break
		}
		seen[cname] = true
		name = cname
	}
	return nil, 0, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
}

// askAround sends the query to the servers in turn, until one answers. That
// the name is unknown is an answer too.
func (s *nameServer) askAround(ctx context.Context, name string) ([]net.IP, string, time.Duration, error) {
	query, id, err := dnsQuery(name)
	if err != nil {
		return nil, "", 0, err
	}
	var errs []error
	for _, server := range s.servers {
		addresses, cname, ttl, err := s.ask(ctx, server, id, query)
		if err == nil || errors.Is(err, errNameUnknown) {
			return addresses, cname, ttl, err
		}
		errs = append(errs, fmt.Errorf("[%s]: %w", server.IP, err))
	}
	return nil, "", 0, errors.Join(errs...)
}

// ask sends the query to one server and reads its answer, asking again when
// none comes: a packet can be lost while the way to the server is found.
func (s *nameServer) ask(ctx context.Context, server *net.UDPAddr, id uint16, query []byte) ([]net.IP, string, time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, dnsAttempt*dnsTries+time.Second)
	defer cancel()
	conn, err := s.dial(server)
	if err != nil {
		return nil, "", 0, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	buf := make([]byte, 4096)
	for range dnsTries {
		if _, err := conn.Write(query); err != nil {
			return nil, "", 0, err
		}
		if err := conn.SetReadDeadline(time.Now().Add(dnsAttempt)); err != nil {
			return nil, "", 0, err
		}
		n, err := conn.Read(buf)
		if err == nil {
			return parseDNSAnswer(buf[:n], id)
		}
		if ctx.Err() != nil {
			return nil, "", 0, ctx.Err()
		}
	}
	return nil, "", 0, errors.New("no answer")
}

// dnsQuery packs a request for the AAAA records of name: the network has
// IPv6 addresses only.
func dnsQuery(name string) (wire []byte, id uint16, err error) {
	qname, err := dnsmessage.NewName(name + ".")
	if err != nil {
		return nil, 0, fmt.Errorf("invalid name %q", name)
	}
	var raw [2]byte
	if _, err = rand.Read(raw[:]); err != nil {
		return nil, 0, err
	}
	id = binary.BigEndian.Uint16(raw[:])
	query := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: id, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: qname, Type: dnsmessage.TypeAAAA, Class: dnsmessage.ClassINET}},
	}
	wire, err = query.Pack()
	return wire, id, err
}

// parseDNSAnswer takes the addresses, the CNAME if the answer holds one
// instead, and the shortest time to live out of a server's answer.
func parseDNSAnswer(wire []byte, id uint16) ([]net.IP, string, time.Duration, error) {
	var response dnsmessage.Message
	if err := response.Unpack(wire); err != nil {
		return nil, "", 0, err
	}
	if response.ID != id {
		return nil, "", 0, errors.New("the answer is to another query")
	}
	if response.RCode == dnsmessage.RCodeNameError {
		return nil, "", 0, errNameUnknown
	}
	if response.RCode != dnsmessage.RCodeSuccess {
		return nil, "", 0, fmt.Errorf("the server answered %v", response.RCode)
	}
	var (
		addresses []net.IP
		cname     string
		ttl       = time.Duration(math.MaxInt64)
	)
	for _, answer := range response.Answers {
		switch body := answer.Body.(type) {
		case *dnsmessage.AAAAResource:
			ip := make(net.IP, net.IPv6len)
			copy(ip, body.AAAA[:])
			addresses = append(addresses, ip)
		case *dnsmessage.CNAMEResource:
			cname = strings.TrimSuffix(body.CNAME.String(), ".")
		default:
			continue
		}
		if lived := time.Duration(answer.Header.TTL) * time.Second; lived < ttl {
			ttl = lived
		}
	}
	return addresses, cname, ttl, nil
}

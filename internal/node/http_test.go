package node

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// TestFetchBetweenNodes fetches pages from one node's address through the
// other's stack, and covers what the node refuses.
func TestFetchBetweenNodes(t *testing.T) {
	a, b := linkedPair(t)
	site := newTestSite(t, b)

	page, err := a.Fetch(HTTPRequest{URL: site.url + "/page", Headers: map[string]string{"User-Agent": "test-agent"}})
	if err != nil {
		t.Fatalf("fetch the page: %v", err)
	}
	if page.Status != 200 || page.StatusText != "OK" || page.URL != site.url+"/page" {
		t.Errorf("got %d %q at %q, want 200 OK at the page", page.Status, page.StatusText, page.URL)
	}
	if string(page.Body) != "<html><body>hello</body></html>" {
		t.Errorf("got the body %q", page.Body)
	}
	for header, want := range map[string]string{
		"content-type": "text/html; charset=utf-8",
		"x-test":       "yes",
		"set-cookie":   "a=b",
	} {
		if got := page.Headers[header]; got != want {
			t.Errorf("%s is %q, want %q", header, got, want)
		}
	}
	if seen := site.last(); seen.Host != strings.TrimPrefix(site.url, "http://") || seen.UserAgent != "test-agent" {
		t.Errorf("the server saw %+v, want the address as host and the agent given", seen)
	}

	// A redirect is left to the caller, with somewhere to go.
	if moved, err := a.Fetch(HTTPRequest{URL: site.url + "/moved"}); err != nil {
		t.Errorf("fetch the redirect: %v", err)
	} else if moved.Status != 302 || moved.Headers["location"] != site.url+"/page" {
		t.Errorf("got %d to %q, want 302 to %s/page", moved.Status, moved.Headers["location"], site.url)
	}

	const payload = "a form's worth of data"
	if echoed, err := a.Fetch(HTTPRequest{
		Method:  "POST",
		URL:     site.url + "/echo",
		Headers: map[string]string{"Content-Type": "text/plain"},
		Body:    []byte(payload),
	}); err != nil {
		t.Errorf("post: %v", err)
	} else if string(echoed.Body) != payload || echoed.Headers["content-type"] != "text/plain" {
		t.Errorf("got %q as %q, want the body back as text/plain", echoed.Body, echoed.Headers["content-type"])
	}

	if head, err := a.Fetch(HTTPRequest{Method: "HEAD", URL: site.url + "/page"}); err != nil {
		t.Errorf("head: %v", err)
	} else if head.Status != 200 || len(head.Body) != 0 {
		t.Errorf("got %d with %d bytes, want 200 and no body", head.Status, len(head.Body))
	}

	before := len(site.requests())
	for address, want := range map[string]error{
		"http://127.0.0.1:80/page": errNotOnNetwork,
		"http://[::1]/":            errNotOnNetwork,
		"https://" + site.url[7:]:  errNotHTTP,
		"file:///etc/passwd":       errNotHTTP,
	} {
		if _, err := a.Fetch(HTTPRequest{URL: address}); !errors.Is(err, want) {
			t.Errorf("fetch %s gave %v, want %v", address, err, want)
		}
	}
	if _, err := a.Fetch(HTTPRequest{URL: "http://"}); err == nil {
		t.Error("an address without a host was accepted")
	}
	if got := len(site.requests()) - before; got != 0 {
		t.Errorf("%d of the refused requests reached the server", got)
	}

	if err := a.Stop(); err != nil {
		t.Fatalf("stop: %v", err)
	}
	if _, err := a.Fetch(HTTPRequest{URL: site.url + "/page"}); err == nil {
		t.Error("a stopped node fetched a page")
	}
}

// TestFetchResolvesNamesOnTheNetwork fetches a page by name: the node asks
// the DNS server it was given, which is on the network too.
func TestFetchResolvesNamesOnTheNetwork(t *testing.T) {
	a, b, resolver := resolvingPair(t)
	site := newTestSite(t, b)

	_, port, _ := net.SplitHostPort(strings.TrimPrefix(site.url, "http://"))
	named := "http://howto.ygg:" + port + "/page"
	for range 2 {
		page, err := a.Fetch(HTTPRequest{URL: named})
		if err != nil {
			t.Fatalf("fetch %s: %v", named, err)
		}
		if page.Status != 200 || string(page.Body) != "<html><body>hello</body></html>" {
			t.Errorf("got %d %q, want the page", page.Status, page.Body)
		}
	}
	// The second fetch found the name in the node's memory of it.
	if asked := resolver.asked(); asked != 1 {
		t.Errorf("the resolver was asked %d times, want once", asked)
	}

	_, err := a.Fetch(HTTPRequest{URL: "http://nobody.ygg:" + port + "/page"})
	var dnsErr *net.DNSError
	if !errors.As(err, &dnsErr) || !dnsErr.IsNotFound {
		t.Errorf("fetching a name nobody knows gave %v, want not found", err)
	}

	if _, err := New(Options{DNS: []string{"127.0.0.1"}}, func(level, line string) {}); !errors.Is(err, errNotOnNetwork) {
		t.Errorf("a DNS server off the network gave %v, want a refusal", err)
	}
}

// TestFetchWayNotFound is what a page says when the way to the server was not
// found in the time the first packets wait for it, that a second connection
// is tried before it is said, and that a server which refuses is still said so.
func TestFetchWayNotFound(t *testing.T) {
	a, b := linkedPair(t)

	// The node is there and refuses the port: its way is found, and the
	// refusal is what the answer says.
	briefly(t, &dialTimeout, 20*time.Second)
	_, err := a.Fetch(HTTPRequest{URL: "http://" + net.JoinHostPort(b.Address(), freePort(t)) + "/"})
	if err == nil || errors.Is(err, errNoWay) || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("fetching a port the node refuses gave %v, want a refusal", err)
	}

	// Nobody is at the address: the way to it is not found in the time the
	// first packets wait, in either connection tried, and the answer says so,
	// to be tried again.
	briefly(t, &dialTimeout, 200*time.Millisecond)
	from := time.Now()
	if _, err := a.Fetch(HTTPRequest{URL: "http://[200:261e::1234]/"}); !errors.Is(err, errNoWay) {
		t.Errorf("fetching an address nobody is at gave %v, want %v", err, errNoWay)
	}
	if took := time.Since(from); took < dialStarts*dialTimeout {
		t.Errorf("the fetch took %s, want no less than the %d connections tried", took, dialStarts)
	}
}

// briefly sets a time budget of the node for one test, and puts it back when
// the test ends.
func briefly(t *testing.T, budget *time.Duration, value time.Duration) {
	t.Helper()
	saved := *budget
	*budget = value
	t.Cleanup(func() { *budget = saved })
}

// TestResolve asks for names as the page's ping does: a name of the network
// comes back as addresses on it, and nothing else does.
func TestResolve(t *testing.T) {
	a, b, resolver := resolvingPair(t)

	for name, want := range map[string][]string{
		"howto.ygg":     {b.Address()},
		"HOWTO.ygg.":    {b.Address()},
		"200:261e::1":   {"200:261e::1"},
		"[200:261e::1]": {"200:261e::1"},
	} {
		got, err := a.Resolve(name)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("resolve %q gave %v, %v; want %v", name, got, err, want)
		}
	}

	var dnsErr *net.DNSError
	if _, err := a.Resolve("nobody.ygg"); !errors.As(err, &dnsErr) || !dnsErr.IsNotFound {
		t.Errorf("resolving a name nobody knows gave %v, want not found", err)
	}
	for _, name := range []string{"elsewhere.ygg", "1.2.3.4", "::1"} {
		if _, err := a.Resolve(name); !errors.Is(err, errNotOnNetwork) {
			t.Errorf("resolving %s, which is off the network, gave %v; want a refusal", name, err)
		}
	}
	for _, name := range []string{"", "  ", "not a name"} {
		if _, err := a.Resolve(name); err == nil {
			t.Errorf("resolving %q was accepted", name)
		}
	}
	// A name is remembered once it has been answered.
	before := resolver.asked()
	if _, err := a.Resolve("howto.ygg"); err != nil {
		t.Errorf("resolve howto.ygg again: %v", err)
	}
	if asked := resolver.asked(); asked != before {
		t.Errorf("the resolver was asked %d more times for a name it had answered", asked-before)
	}

	if err := a.Stop(); err != nil {
		t.Fatalf("stop: %v", err)
	}
	if _, err := a.Resolve("howto.ygg"); err == nil {
		t.Error("a stopped node resolved a name")
	}
}

// resolvingPair links two nodes, the first of which resolves names through a
// DNS server on the second, and waits for the link to come up.
func resolvingPair(t *testing.T) (a, b *Node, resolver *testDNS) {
	t.Helper()
	log := func(level, line string) {}
	listen := "ws://127.0.0.1:" + freePort(t) + "?origin=*"
	b, err := New(Options{Listen: []string{listen}}, log)
	if err != nil {
		t.Fatalf("start listener node: %v", err)
	}
	t.Cleanup(func() { _ = b.Stop() })
	resolver = newTestDNS(t, b)

	a, err = New(Options{DNS: []string{resolver.url()}}, log)
	if err != nil {
		t.Fatalf("start client node: %v", err)
	}
	t.Cleanup(func() { _ = a.Stop() })
	if err := a.AddPeer(strings.SplitN(listen, "?", 2)[0]); err != nil {
		t.Fatalf("add peer: %v", err)
	}
	waitForLink(t, a)
	return a, b, resolver
}

func TestIsOnNetwork(t *testing.T) {
	on := []string{"200::1", "201:9b0a:8dca:2be0:f2c0:4313:b8d3:a23d", "300:1234::", "3ff:ffff::1"}
	off := []string{"127.0.0.1", "::1", "fe80::1", "2001:db8::1", "400::1", "1.2.3.4", ""}
	for _, s := range on {
		if ip := net.ParseIP(s); !isOnNetwork(ip) {
			t.Errorf("%s is not taken for an address on the network", s)
		}
	}
	for _, s := range off {
		if ip := net.ParseIP(s); isOnNetwork(ip) {
			t.Errorf("%s is taken for an address on the network", s)
		}
	}
	if isOnNetwork(nil) {
		t.Error("no address is on the network")
	}
}

// testDNS answers for howto.ygg with the node's address, for elsewhere.ygg
// with one off the network, and counts the questions.
type testDNS struct {
	conn    net.PacketConn
	address [16]byte
	mu      sync.Mutex
	count   int
}

func newTestDNS(t *testing.T, n *Node) *testDNS {
	t.Helper()
	port, err := strconv.Atoi(freePort(t))
	if err != nil {
		t.Fatalf("pick a port for DNS: %v", err)
	}
	conn, err := n.stack.ListenUDP(&net.UDPAddr{IP: net.ParseIP(n.Address()), Port: port})
	if err != nil {
		t.Fatalf("listen for DNS: %v", err)
	}
	resolver := &testDNS{conn: conn}
	copy(resolver.address[:], net.ParseIP(n.Address()))
	go resolver.serve()
	t.Cleanup(func() { conn.Close() })
	return resolver
}

// url is the resolver's address, as a DNS option takes it.
func (s *testDNS) url() string { return s.conn.LocalAddr().String() }

func (s *testDNS) asked() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.count
}

func (s *testDNS) serve() {
	buf := make([]byte, 1500)
	for {
		n, from, err := s.conn.ReadFrom(buf)
		if err != nil {
			return
		}
		var query dnsmessage.Message
		if err := query.Unpack(buf[:n]); err != nil || len(query.Questions) != 1 {
			continue
		}
		s.mu.Lock()
		s.count++
		s.mu.Unlock()
		question := query.Questions[0]
		response := dnsmessage.Message{
			Header: dnsmessage.Header{
				ID:                 query.ID,
				Response:           true,
				Authoritative:      true,
				RecursionAvailable: true,
			},
			Questions: query.Questions,
		}
		var answer net.IP
		switch strings.ToLower(question.Name.String()) {
		case "howto.ygg.":
			answer = s.address[:]
		case "elsewhere.ygg.":
			answer = net.ParseIP("2001:db8::1")
		}
		// Any other name is answered with no address, as a server that knows
		// no such name would.
		if answer != nil {
			var bytes [16]byte
			copy(bytes[:], answer.To16())
			response.Answers = []dnsmessage.Resource{{
				Header: dnsmessage.ResourceHeader{Name: question.Name, Type: dnsmessage.TypeAAAA, Class: dnsmessage.ClassINET, TTL: 60},
				Body:   &dnsmessage.AAAAResource{AAAA: bytes},
			}}
		}
		wire, err := response.Pack()
		if err != nil {
			continue
		}
		_, _ = s.conn.WriteTo(wire, from)
	}
}

// seenRequest is what a test site remembers of one request.
type seenRequest struct {
	Method, URL, Host, UserAgent, Referer, Body string
}

// testSite serves a few pages on a node's address: a page, a redirect to it,
// a page that answers with what it was sent, and records every request.
type testSite struct {
	url      string
	mu       sync.Mutex
	received []seenRequest
}

func newTestSite(t *testing.T, n *Node) *testSite {
	t.Helper()
	// The stack does not report a port of its own choosing, so one is picked.
	ln, err := n.ListenTCP(net.JoinHostPort(n.Address(), freePort(t)))
	if err != nil {
		t.Fatalf("listen for HTTP: %v", err)
	}
	site := &testSite{url: "http://" + ln.Addr().String()}
	server := &http.Server{Handler: site}
	go func() { _ = server.Serve(ln) }()
	t.Cleanup(func() { _ = server.Close() })
	return site
}

func (s *testSite) last() seenRequest {
	all := s.requests()
	return all[len(all)-1]
}

func (s *testSite) requests() []seenRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]seenRequest(nil), s.received...)
}

func (s *testSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.received = append(s.received, seenRequest{
		Method:    r.Method,
		URL:       r.URL.RequestURI(),
		Host:      r.Host,
		UserAgent: r.Header.Get("User-Agent"),
		Referer:   r.Header.Get("Referer"),
		Body:      string(body),
	})
	s.mu.Unlock()
	switch r.URL.Path {
	case "/page":
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Set-Cookie", "a=b")
		w.Header().Set("X-Test", "yes")
		fmt.Fprint(w, "<html><body>hello</body></html>")
	case "/moved":
		http.Redirect(w, r, "/page", http.StatusFound)
	case "/echo":
		w.Header().Set("Content-Type", r.Header.Get("Content-Type"))
		_, _ = w.Write(body)
	default:
		http.NotFound(w, r)
	}
}

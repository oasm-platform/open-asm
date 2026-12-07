package egress

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/proxy"

	"oasm-worker/internal/egress/upstream"
	"oasm-worker/internal/security"
)

const routeTok = "exec-secret-token-7f3a"

// hangReply makes a fakeUpstream accept the CONNECT and never answer, as a
// proxy does while it waits on a blackholed target.
const hangReply = "\x00hang"

// fakeUpstream is an upstream proxy on loopback. respond == "" tunnels
// CONNECT to the requested target; hangReply never answers; anything else
// is written back verbatim.
type fakeUpstream struct {
	ln      net.Listener
	respond string
	conns   atomic.Int32
	mu      sync.Mutex
	seen    bytes.Buffer
	targets []string
}

func startFakeUpstream(t *testing.T, respond string) *fakeUpstream {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeUpstream{ln: ln, respond: respond}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			f.conns.Add(1)
			go f.serve(c)
		}
	}()
	return f
}

func (f *fakeUpstream) Write(b []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.seen.Write(b)
}

func (f *fakeUpstream) received() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.seen.String()
}

func (f *fakeUpstream) connectTargets() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.targets...)
}

func (f *fakeUpstream) serve(c net.Conn) {
	defer c.Close()
	br := bufio.NewReader(io.TeeReader(c, f))
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	f.mu.Lock()
	f.targets = append(f.targets, req.Method+" "+req.Host)
	f.mu.Unlock()
	if f.respond == hangReply {
		_, _ = io.Copy(io.Discard, br)
		return
	}
	if f.respond != "" {
		_, _ = io.WriteString(c, f.respond)
		return
	}
	up, err := net.Dial("tcp", req.Host)
	if err != nil {
		_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
		return
	}
	defer up.Close()
	_, _ = io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n")
	go func() {
		_, _ = io.Copy(up, br)
		_ = up.(*net.TCPConn).CloseWrite()
	}()
	_, _ = io.Copy(c, up)
}

// refusedAddr is a loopback port nobody listens on.
func refusedAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	return addr
}

// echoBackend answers each connection with "echo:" + the first read.
type echoBackend struct {
	addr  string
	conns atomic.Int32
}

func startEchoBackend(t *testing.T) *echoBackend {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	b := &echoBackend{addr: ln.Addr().String()}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			b.conns.Add(1)
			go func() {
				defer c.Close()
				buf := make([]byte, 64)
				n, _ := c.Read(buf)
				_, _ = c.Write([]byte("echo:" + string(buf[:n])))
			}()
		}
	}()
	return b
}

type logBuf struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *logBuf) logger() Logger {
	return testLogger(func(format string, args ...any) {
		l.mu.Lock()
		defer l.mu.Unlock()
		fmt.Fprintf(&l.b, format+"\n", args...)
	})
}

func (l *logBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// blackhole as a mapped address makes the TCP connect hang until ctx ends.
const blackhole = "blackhole"

// routedEnv is an egress server whose exec identity "exec-test" (token
// routeTok) follows routes. Proxies are addressed at public TEST-NET IPs
// that dialIP maps onto loopback listeners.
type routedEnv struct {
	srv         *Server
	logs        *logBuf
	directDials atomic.Int32
	mu          sync.Mutex
	routes      map[string]Route
	mapped      map[string]string
	ipDials     map[string]int
}

func startRouted(t *testing.T, opts Options) *routedEnv {
	t.Helper()
	env := &routedEnv{logs: &logBuf{}, routes: map[string]Route{}, mapped: map[string]string{}, ipDials: map[string]int{}}
	opts.Allow = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	opts.Logger = env.logs.logger()
	if opts.Routes == nil {
		opts.Routes = func(label string) (Route, bool) {
			env.mu.Lock()
			defer env.mu.Unlock()
			r, ok := env.routes[label]
			return r, ok
		}
	}
	srv, err := NewServer("127.0.0.1:0", testAuth(routeTok), opts)
	if err != nil {
		t.Fatal(err)
	}
	vetted := srv.dial
	srv.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		env.directDials.Add(1)
		return vetted(ctx, network, addr)
	}
	srv.dialIP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		env.mu.Lock()
		env.ipDials[addr]++
		real, ok := env.mapped[addr]
		env.mu.Unlock()
		if ok && real == blackhole {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		if ok {
			addr = real
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	env.srv = srv
	t.Cleanup(func() { _ = srv.Close() })
	go func() { _ = srv.Serve(t.Context()) }()
	return env
}

// proxyAt returns an HTTP proxy at the public ip whose connections reach real.
func (env *routedEnv) proxyAt(id, ip, real string) upstream.Proxy {
	env.mu.Lock()
	defer env.mu.Unlock()
	env.mapped[ip+":3128"] = real
	return upstream.Proxy{ID: id, Protocol: upstream.HTTP, Host: ip, Port: 3128}
}

func (env *routedEnv) setRoute(label string, r Route) {
	env.mu.Lock()
	defer env.mu.Unlock()
	env.routes[label] = r
}

func (env *routedEnv) dropRoute(label string) {
	env.mu.Lock()
	defer env.mu.Unlock()
	delete(env.routes, label)
}

func (env *routedEnv) dialsTo(ip string) int {
	env.mu.Lock()
	defer env.mu.Unlock()
	return env.ipDials[ip+":3128"]
}

// connectStatus sends CONNECT target and returns the status and the conn.
func connectStatus(t *testing.T, srv *Server, tok, target string) (int, net.Conn) {
	t.Helper()
	c, err := net.Dial("tcp", srv.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	_ = c.SetDeadline(time.Now().Add(15 * time.Second))
	fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: %s\r\n\r\n", target, target, basicFor(tok))
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		t.Fatalf("CONNECT %s: %v", target, err)
	}
	return resp.StatusCode, &readerConn{Conn: c, r: br}
}

func echoThroughTunnel(t *testing.T, c net.Conn, msg string) {
	t.Helper()
	fmt.Fprint(c, msg)
	got, _ := io.ReadAll(c)
	if string(got) != "echo:"+msg {
		t.Fatalf("tunnel echo = %q", got)
	}
}

func getStatus(t *testing.T, srv *Server, tok, target string) (int, string) {
	t.Helper()
	resp, err := proxyClient(srv, tok).Get(target)
	if err != nil {
		t.Fatalf("GET %s: %v", target, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func socksDial(t *testing.T, srv *Server, tok, target string) (net.Conn, error) {
	t.Helper()
	d, err := proxy.SOCKS5("tcp", srv.Addr().String(), &proxy.Auth{User: "oasm", Password: tok}, proxy.Direct)
	if err != nil {
		t.Fatal(err)
	}
	return d.Dial("tcp", target)
}

func wantDenied(t *testing.T, env *routedEnv, target string) {
	t.Helper()
	if code, _ := connectStatus(t, env.srv, routeTok, target); code != http.StatusForbidden {
		t.Fatalf("CONNECT status = %d, want 403", code)
	}
	if code, _ := getStatus(t, env.srv, routeTok, "http://"+target+"/"); code != http.StatusForbidden {
		t.Fatalf("GET status = %d, want 403", code)
	}
	if c, err := socksDial(t, env.srv, routeTok, target); err == nil {
		c.Close()
		t.Fatal("SOCKS dial must fail")
	}
}

func TestDialForUnknownLabelDenied(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	wantDenied(t, env, backend.addr)
	if env.directDials.Load() != 0 || backend.conns.Load() != 0 {
		t.Fatalf("direct dials = %d, backend conns = %d, want 0", env.directDials.Load(), backend.conns.Load())
	}
	if !strings.Contains(env.logs.String(), "reason=no-route") {
		t.Fatalf("want a no-route log line, got:\n%s", env.logs)
	}
}

// A pooled container whose creator released it keeps its token valid but
// loses its route: it must not fall back to a direct dial.
func TestDialForIdlePooledContainerDenied(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	env.setRoute("exec-test", Route{WorkspaceID: "ws1"})
	code, c := connectStatus(t, env.srv, routeTok, backend.addr)
	if code != http.StatusOK {
		t.Fatalf("direct route CONNECT status = %d", code)
	}
	echoThroughTunnel(t, c, "before-release")

	env.dropRoute("exec-test")
	wantDenied(t, env, backend.addr)
	if backend.conns.Load() != 1 {
		t.Fatalf("backend conns = %d, want 1", backend.conns.Load())
	}
}

func TestDialForNilRoutesIsDirect(t *testing.T) {
	srv := startEgress(t, testAuth(routeTok), localDialer())
	backend := startEchoBackend(t)
	_, port, _ := net.SplitHostPort(backend.addr)
	code, c := connectStatus(t, srv, routeTok, "localhost:"+port)
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	echoThroughTunnel(t, c, "direct")
}

func TestDialForUsesUpstream(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	fp := startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", fp.ln.Addr().String())}})

	code, c := connectStatus(t, env.srv, routeTok, backend.addr)
	if code != http.StatusOK {
		t.Fatalf("CONNECT status = %d", code)
	}
	echoThroughTunnel(t, c, "via-proxy")

	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "web:%s", r.URL.Path)
	}))
	t.Cleanup(web.Close)
	if code, body := getStatus(t, env.srv, routeTok, web.URL+"/page"); code != http.StatusOK || body != "web:/page" {
		t.Fatalf("GET = %d %q", code, body)
	}

	c2, err := socksDial(t, env.srv, routeTok, backend.addr)
	if err != nil {
		t.Fatalf("SOCKS dial: %v", err)
	}
	echoThroughTunnel(t, c2, "via-socks")

	want := []string{"CONNECT " + backend.addr, "CONNECT " + web.Listener.Addr().String(), "CONNECT " + backend.addr}
	if got := fp.connectTargets(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("proxy saw %v, want %v", got, want)
	}
	if strings.Contains(fp.received(), routeTok) || strings.Contains(fp.received(), base64.StdEncoding.EncodeToString([]byte("oasm:"+routeTok))) {
		t.Fatal("the execution token reached the upstream proxy")
	}
	if env.directDials.Load() != 0 {
		t.Fatalf("direct dials = %d, want 0", env.directDials.Load())
	}
}

func TestDialForRoundRobin(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	f1, f2 := startFakeUpstream(t, ""), startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", f1.ln.Addr().String()),
		env.proxyAt("p2", "192.0.2.2", f2.ln.Addr().String()),
	}})
	for i := range 4 {
		code, c := connectStatus(t, env.srv, routeTok, backend.addr)
		if code != http.StatusOK {
			t.Fatalf("conn %d status = %d", i, code)
		}
		echoThroughTunnel(t, c, "rr")
	}
	if f1.conns.Load() != 2 || f2.conns.Load() != 2 {
		t.Fatalf("proxy conns = %d/%d, want 2/2", f1.conns.Load(), f2.conns.Load())
	}
}

func TestDialForFailover(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	f2 := startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", refusedAddr(t)),
		env.proxyAt("p2", "192.0.2.2", f2.ln.Addr().String()),
	}})
	for i := range 8 {
		code, c := connectStatus(t, env.srv, routeTok, backend.addr)
		if code != http.StatusOK {
			t.Fatalf("conn %d status = %d", i, code)
		}
		echoThroughTunnel(t, c, "fo")
	}
	// Round-robin starts at p1 on conns 0, 2, 4, 6; the third failure opens
	// its breaker, so conn 6 skips it.
	if got := env.dialsTo("192.0.2.1"); got != breakerThreshold {
		t.Fatalf("dials to dead proxy = %d, want %d", got, breakerThreshold)
	}
	if env.srv.breaker.openUntil("ws1/p1").IsZero() {
		t.Fatal("breaker for p1 must be open")
	}
	if f2.conns.Load() != 8 {
		t.Fatalf("healthy proxy conns = %d, want 8", f2.conns.Load())
	}
	if !strings.Contains(env.logs.String(), "egress upstream exec=exec-test proxy=p1 kind=proxy_unreachable target="+backend.addr) {
		t.Fatalf("want an upstream failure line, got:\n%s", env.logs)
	}
}

// A refusal relayed by a working proxy is the target's answer: another
// proxy would get the same one, and the proxy stays healthy.
func TestDialForTargetErrorNoFailover(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	f1 := startFakeUpstream(t, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
	f2 := startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", f1.ln.Addr().String()),
		env.proxyAt("p2", "192.0.2.2", f2.ln.Addr().String()),
	}})
	if code, _ := connectStatus(t, env.srv, routeTok, backend.addr); code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", code)
	}
	if f2.conns.Load() != 0 {
		t.Fatal("a target error must not fail over")
	}
	env.srv.breaker.mu.Lock()
	_, tracked := env.srv.breaker.m["ws1/p1"]
	env.srv.breaker.mu.Unlock()
	if tracked {
		t.Fatal("a target error must not count toward the breaker")
	}
}

func TestDialForExhaustedNeverDirect(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", refusedAddr(t)),
		env.proxyAt("p2", "192.0.2.2", refusedAddr(t)),
	}})
	if code, _ := connectStatus(t, env.srv, routeTok, backend.addr); code != http.StatusBadGateway {
		t.Fatalf("CONNECT status = %d, want 502", code)
	}
	if code, body := getStatus(t, env.srv, routeTok, "http://"+backend.addr+"/"); code != http.StatusBadGateway || !strings.Contains(body, "upstream error") {
		t.Fatalf("GET = %d %q, want 502 upstream error", code, body)
	}
	if c, err := socksDial(t, env.srv, routeTok, backend.addr); err == nil {
		c.Close()
		t.Fatal("SOCKS dial must fail")
	}
	if backend.conns.Load() != 0 || env.directDials.Load() != 0 {
		t.Fatalf("backend conns = %d, direct dials = %d, want 0", backend.conns.Load(), env.directDials.Load())
	}
	if !strings.Contains(env.logs.String(), "kind=exhausted") {
		t.Fatalf("want an exhausted line, got:\n%s", env.logs)
	}
}

// All proxies with open breakers: the one closing soonest still gets one
// try rather than the connection failing outright.
func TestDialForAllOpenTriesSoonest(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	f1, f2 := startFakeUpstream(t, ""), startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", f1.ln.Addr().String()),
		env.proxyAt("p2", "192.0.2.2", f2.ln.Addr().String()),
	}})
	for range breakerThreshold {
		env.srv.breaker.failure("ws1/p2")
	}
	time.Sleep(10 * time.Millisecond)
	for range breakerThreshold {
		env.srv.breaker.failure("ws1/p1")
	}
	code, c := connectStatus(t, env.srv, routeTok, backend.addr)
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	echoThroughTunnel(t, c, "soonest")
	if f1.conns.Load() != 0 || f2.conns.Load() != 1 {
		t.Fatalf("proxy conns = %d/%d, want 0/1", f1.conns.Load(), f2.conns.Load())
	}
	if !env.srv.breaker.openUntil("ws1/p2").IsZero() {
		t.Fatal("a successful probe must close the breaker")
	}
}

func TestDialForTargetPolicyBeforeUpstream(t *testing.T) {
	env := startRouted(t, Options{})
	fp := startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", fp.ln.Addr().String())}})
	wantDenied(t, env, "169.254.169.254:80")

	// Past the call sites' literal check: a name resolving to metadata.
	_, err := env.srv.dialFor(t.Context(), identity{label: "exec-test"}, "tcp", "metadata.google.internal:80")
	var be *blockedError
	if !errors.As(err, &be) {
		t.Fatalf("err = %v, want a policy denial", err)
	}
	if fp.conns.Load() != 0 || env.dialsTo("192.0.2.1") != 0 {
		t.Fatal("a denied target must never reach the proxy")
	}
}

// Every proxy-level failure is logged and answered without the proxy host,
// its address or credentials.
func TestUpstreamErrorsNeverLeakCredentials(t *testing.T) {
	const user, pass, host = "leak-user-91", "leak-pass-37", "leaky-proxy.example.com"
	secrets := []string{user, pass, host, "192.0.2.", "10.9.8.7", base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))}

	ca, err := security.NewInterceptionCA(time.Now)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := ca.Leaf(host)
	if err != nil {
		t.Fatal(err)
	}
	tlsLn, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{*leaf}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tlsLn.Close() })
	go func() {
		for {
			c, err := tlsLn.Accept()
			if err != nil {
				return
			}
			go func() { _ = c.(*tls.Conn).Handshake(); c.Close() }()
		}
	}()
	socksLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { socksLn.Close() })
	go func() {
		for {
			c, err := socksLn.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				buf := make([]byte, 512)
				_, _ = c.Read(buf)                 // greeting
				_, _ = c.Write([]byte{0x05, 0x02}) // username/password
				_, _ = c.Read(buf)                 // credentials
				_, _ = c.Write([]byte{0x01, 0x01}) // refused
			}()
		}
	}()
	f407 := startFakeUpstream(t, "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\""+host+"\"\r\n\r\n")

	run := NewRunCredentials()
	sink := newEventSink(t)
	env := startRouted(t, Options{Runs: run, Recorder: sink.rec})
	env.srv.proxyRoots = x509.NewCertPool()
	env.mu.Lock()
	env.mapped["192.0.2.1:3128"] = f407.ln.Addr().String()
	env.mapped["192.0.2.2:3128"] = tlsLn.Addr().String()
	env.mapped["192.0.2.3:1080"] = socksLn.Addr().String()
	env.mu.Unlock()
	names := map[string]string{host: "192.0.2.2", "http-" + host: "192.0.2.1", "socks-" + host: "192.0.2.3", "private-" + host: "10.9.8.7"}
	lookup := env.srv.lookup
	env.srv.lookup = func(ctx context.Context, h string) ([]string, error) {
		if ip, ok := names[h]; ok {
			return []string{ip}, nil
		}
		return lookup(ctx, h)
	}
	backend := startEchoBackend(t)

	cases := map[string]upstream.Proxy{
		"407":          {ID: "p-auth", Protocol: upstream.HTTP, Host: "http-" + host, Port: 3128, Username: user, Password: pass},
		"tls-verify":   {ID: "p-tls", Protocol: upstream.HTTPS, Host: host, Port: 3128, Username: user, Password: pass},
		"socks-auth":   {ID: "p-socks", Protocol: upstream.SOCKS5, Host: "socks-" + host, Port: 1080, Username: user, Password: pass},
		"proxy-policy": {ID: "p-policy", Protocol: upstream.HTTP, Host: "private-" + host, Port: 3128, Username: user, Password: pass},
		"invalid":      {ID: "p-invalid", Protocol: upstream.HTTP, Host: "localhost", Port: 3128, Username: user, Password: pass},
	}
	var all []upstream.Proxy
	for name, p := range cases {
		all = append(all, p)
		env.setRoute("exec-test", Route{WorkspaceID: "ws-" + name, Upstream: []upstream.Proxy{p}})
		code, c := connectStatus(t, env.srv, routeTok, backend.addr)
		body, _ := io.ReadAll(c)
		if code != http.StatusBadGateway {
			t.Fatalf("%s: status = %d, want 502", name, code)
		}
		_, gbody := getStatus(t, env.srv, routeTok, "http://"+backend.addr+"/")
		for _, s := range secrets {
			if strings.Contains(string(body), s) || strings.Contains(gbody, s) {
				t.Fatalf("%s: response leaks %q", name, s)
			}
		}
	}
	env.setRoute("exec-test", Route{WorkspaceID: "ws-all", Upstream: all})
	if code, _ := connectStatus(t, env.srv, routeTok, backend.addr); code != http.StatusBadGateway {
		t.Fatalf("exhausted: status = %d, want 502", code)
	}
	_, err = env.srv.dialFor(t.Context(), identity{label: "exec-test"}, "tcp", backend.addr)
	var ue *upstream.Error
	if !errors.As(err, &ue) || ue.Kind != upstream.Exhausted {
		t.Fatalf("err = %v, want exhausted", err)
	}
	for _, s := range secrets {
		if strings.Contains(err.Error(), s) {
			t.Fatalf("error leaks %q", s)
		}
	}

	logs := env.logs.String()
	for _, want := range []string{"proxy=p-auth kind=proxy_auth", "proxy=p-tls kind=proxy_unreachable", "proxy=p-socks kind=proxy_auth", "proxy=p-policy kind=proxy_policy", "proxy= kind=proxy_policy", "kind=exhausted"} {
		if !strings.Contains(logs, want) {
			t.Errorf("logs miss %q:\n%s", want, logs)
		}
	}
	for _, s := range secrets {
		if strings.Contains(logs, s) {
			t.Fatalf("logs leak %q:\n%s", s, logs)
		}
	}
	// Exec identities are never recorded; a recorded row would be the only
	// other place an upstream error could surface.
	select {
	case e := <-sink.ch:
		for _, s := range secrets {
			if strings.Contains(fmt.Sprintf("%+v", e), s) {
				t.Fatalf("event leaks %q", s)
			}
		}
	default:
	}
	if backend.conns.Load() != 0 {
		t.Fatal("a failed route must never dial the target directly")
	}
}

// Run identities (agent host commands) stay direct even on the redial after
// an intercepted handshake fails; exec identities take their route there too.
func TestInterceptRedialUsesRoute(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	env.srv.upstreamRoots = x509.NewCertPool()
	var routed atomic.Int32
	env.srv.routes = func(string) (Route, bool) {
		routed.Add(1)
		return Route{}, false
	}
	var dials atomic.Int32
	dial := env.srv.dial
	env.srv.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dials.Add(1)
		return dial(ctx, network, addr)
	}
	c := env.wantUpstreamLeaf(t, env.token(t, true), &tls.Config{})
	c.Close()
	if dials.Load() != 2 || routed.Load() != 0 {
		t.Fatalf("dials = %d, route lookups = %d; want 2 direct dials, no lookup", dials.Load(), routed.Load())
	}

	// The exec identity path the redial shares.
	fp := startFakeUpstream(t, "")
	backend := startEchoBackend(t)
	env.srv.allow = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	env.srv.dialIP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == "192.0.2.1:3128" {
			addr = fp.ln.Addr().String()
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	env.srv.routes = func(label string) (Route, bool) {
		return Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{{ID: "p1", Protocol: upstream.HTTP, Host: "192.0.2.1", Port: 3128}}}, label == "exec-test"
	}
	up, err := env.srv.dialFor(t.Context(), identity{label: "exec-test"}, "tcp", backend.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer up.Close()
	echoThroughTunnel(t, up, "redial")
	if fp.conns.Load() != 1 || dials.Load() != 2 {
		t.Fatalf("proxy conns = %d, direct dials = %d", fp.conns.Load(), dials.Load())
	}
}

// silentUpstream accepts and never answers.
func silentUpstream(t *testing.T) (addr string, conns *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	conns = &atomic.Int32{}
	var mu sync.Mutex
	var held []net.Conn
	t.Cleanup(func() {
		ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range held {
			c.Close()
		}
	})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			held = append(held, c)
			mu.Unlock()
			conns.Add(1)
		}
	}()
	return ln.Addr().String(), conns
}

func TestDialForAttemptTimeoutFailsOver(t *testing.T) {
	env := startRouted(t, Options{})
	env.srv.attemptTO = 200 * time.Millisecond
	backend := startEchoBackend(t)
	f2 := startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", blackhole),
		env.proxyAt("p2", "192.0.2.2", f2.ln.Addr().String()),
	}})
	start := time.Now()
	code, c := connectStatus(t, env.srv, routeTok, backend.addr)
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	echoThroughTunnel(t, c, "timeout")
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("failover took %v", d)
	}
	// The attempt's own timeout, with budget left, is the proxy's fault.
	env.srv.breaker.mu.Lock()
	fails := env.srv.breaker.m["ws1/p1"]
	env.srv.breaker.mu.Unlock()
	if fails == nil || fails.fails != 1 {
		t.Fatalf("breaker entry = %+v, want one failure", fails)
	}
}

// The whole dial stays inside dialTO however many proxies time out.
func TestDialForTotalBudget(t *testing.T) {
	env := startRouted(t, Options{DialTimeout: 300 * time.Millisecond})
	env.srv.attemptTO = 200 * time.Millisecond
	backend := startEchoBackend(t)
	var proxies []upstream.Proxy
	for i := range 5 {
		proxies = append(proxies, env.proxyAt(fmt.Sprintf("p%d", i), fmt.Sprintf("192.0.2.%d", i+1), blackhole))
	}
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: proxies})
	start := time.Now()
	_, err := env.srv.dialFor(t.Context(), identity{label: "exec-test"}, "tcp", backend.addr)
	var ue *upstream.Error
	if !errors.As(err, &ue) || ue.Kind != upstream.Exhausted {
		t.Fatalf("err = %v, want exhausted", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("dial took %v, want about dialTO", d)
	}
	if env.dialsTo("192.0.2.3") != 0 {
		t.Fatal("no attempt may start once the budget is spent")
	}
}

func TestDialForConcurrencyBound(t *testing.T) {
	env := startRouted(t, Options{DialTimeout: time.Minute})
	env.srv.attemptTO = time.Minute
	backend := startEchoBackend(t)
	silent, conns := silentUpstream(t)
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", silent)}})

	ctx, cancel := context.WithCancel(t.Context())
	var wg sync.WaitGroup
	for range maxUpstreamDialsPerRoute {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if c, err := env.srv.dialFor(ctx, identity{label: "exec-test"}, "tcp", backend.addr); err == nil {
				c.Close()
			}
		}()
	}
	defer func() { cancel(); wg.Wait() }()
	deadline := time.Now().Add(5 * time.Second)
	for conns.Load() < maxUpstreamDialsPerRoute && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if conns.Load() != maxUpstreamDialsPerRoute {
		t.Fatalf("in-flight dials = %d, want %d", conns.Load(), maxUpstreamDialsPerRoute)
	}

	short, stop := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer stop()
	_, err := env.srv.dialFor(short, identity{label: "exec-test"}, "tcp", backend.addr)
	var ue *upstream.Error
	if !errors.As(err, &ue) || ue.Kind != upstream.Exhausted {
		t.Fatalf("err = %v, want exhausted while the route is saturated", err)
	}
	if conns.Load() != maxUpstreamDialsPerRoute {
		t.Fatalf("dial %d reached the proxy", conns.Load())
	}

	// Another execution is not held up by this one.
	f := startFakeUpstream(t, "")
	env.setRoute("exec-other", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{env.proxyAt("p2", "192.0.2.2", f.ln.Addr().String())}})
	c, err := env.srv.dialFor(t.Context(), identity{label: "exec-other"}, "tcp", backend.addr)
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
}

func TestRouteStatesBounded(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	r := newRouteStates(clk.now)
	busy := r.get("busy")
	busy.sem <- struct{}{}
	for i := range maxRouteStates - 1 {
		if i == 1 {
			clk.t = clk.t.Add(time.Second)
		}
		r.get(fmt.Sprintf("exec-%d", i))
	}
	r.get("new")
	if len(r.m) != maxRouteStates {
		t.Fatalf("len = %d", len(r.m))
	}
	if _, ok := r.m["exec-0"]; ok {
		t.Fatal("the least recently used idle state must go")
	}
	if r.m["busy"] != busy {
		t.Fatal("a state with dials in flight must stay")
	}
	clk.t = clk.t.Add(routeStateIdle)
	r.get("newer")
	if len(r.m) != 2 || r.m["busy"] != busy {
		t.Fatalf("idle states must all go first, len = %d", len(r.m))
	}
}

func breakerFor(env *routedEnv, key string) *breakerEntry {
	env.srv.breaker.mu.Lock()
	defer env.srv.breaker.mu.Unlock()
	return env.srv.breaker.m[key]
}

// A dial that runs out of its own budget (queued on the route semaphore,
// slow target DNS) says nothing about the proxy: no strike against it.
func TestDialForBudgetTimeoutNotCountedAgainstProxy(t *testing.T) {
	env := startRouted(t, Options{DialTimeout: 300 * time.Millisecond})
	env.srv.attemptTO = time.Minute
	backend := startEchoBackend(t)
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", blackhole)}})

	var wg sync.WaitGroup
	for range maxUpstreamDialsPerRoute + 1 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if c, err := env.srv.dialFor(t.Context(), identity{label: "exec-test"}, "tcp", backend.addr); err == nil {
				c.Close()
			}
		}()
	}
	wg.Wait()
	if e := breakerFor(env, "ws1/p1"); e != nil {
		t.Fatalf("breaker entry = %+v, want none", e)
	}

	// A queued dial reaching a healthy proxy with a nearly spent budget.
	f := startFakeUpstream(t, "")
	env.mu.Lock()
	env.mapped["192.0.2.1:3128"] = f.ln.Addr().String()
	env.mu.Unlock()
	ctx, cancel := context.WithTimeout(t.Context(), time.Millisecond)
	defer cancel()
	time.Sleep(2 * time.Millisecond)
	if _, err := env.srv.dialFor(ctx, identity{label: "exec-test"}, "tcp", backend.addr); err == nil {
		t.Fatal("a dial with no budget left must fail")
	}
	if e := breakerFor(env, "ws1/p1"); e != nil {
		t.Fatalf("breaker entry = %+v, want none", e)
	}
}

// A healthy proxy waiting on a blackholed target: 502, the next proxy
// would wait just the same, and the proxy is not blamed.
func TestDialForBlackholedTargetNoFailover(t *testing.T) {
	env := startRouted(t, Options{})
	env.srv.attemptTO = 200 * time.Millisecond
	backend := startEchoBackend(t)
	f1, f2 := startFakeUpstream(t, hangReply), startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{
		env.proxyAt("p1", "192.0.2.1", f1.ln.Addr().String()),
		env.proxyAt("p2", "192.0.2.2", f2.ln.Addr().String()),
	}})
	if code, _ := connectStatus(t, env.srv, routeTok, backend.addr); code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", code)
	}
	if f1.conns.Load() != 1 || f2.conns.Load() != 0 {
		t.Fatalf("proxy conns = %d/%d, want 1/0", f1.conns.Load(), f2.conns.Load())
	}
	if e := breakerFor(env, "ws1/p1"); e != nil {
		t.Fatalf("breaker entry = %+v, want none", e)
	}
	if !strings.Contains(env.logs.String(), "proxy=p1 kind=target target="+backend.addr) {
		t.Fatalf("want a target line, got:\n%s", env.logs)
	}
}

// One line per refused connection, carrying the specific reason.
func TestDialForLogsOnceWithReason(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	count := func(sub string) int { return strings.Count(env.logs.String(), sub) }

	wantDenied(t, env, backend.addr) // CONNECT, GET, SOCKS
	if n := count("egress deny"); n != 3 {
		t.Fatalf("deny lines = %d, want 3:\n%s", n, env.logs)
	}
	if n := count("reason=no-route"); n != 3 {
		t.Fatalf("no-route lines = %d, want 3:\n%s", n, env.logs)
	}

	env.setRoute("exec-test", Route{WorkspaceID: "ws1", Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", refusedAddr(t))}})
	if code, _ := connectStatus(t, env.srv, routeTok, backend.addr); code != http.StatusBadGateway {
		t.Fatalf("status = %d", code)
	}
	if c, err := socksDial(t, env.srv, routeTok, backend.addr); err == nil {
		c.Close()
		t.Fatal("SOCKS dial must fail")
	}
	if n := count("kind=exhausted"); n != 2 {
		t.Fatalf("exhausted lines = %d, want 2:\n%s", n, env.logs)
	}
	if n := count("egress upstream error"); n != 0 {
		t.Fatalf("generic upstream lines = %d, want 0:\n%s", n, env.logs)
	}
	for _, l := range strings.Split(env.logs.String(), "\n") {
		if strings.Contains(l, "kind=") && strings.Contains(l, "kind=proxy ") {
			t.Fatalf("kind must be one token: %q", l)
		}
	}
}

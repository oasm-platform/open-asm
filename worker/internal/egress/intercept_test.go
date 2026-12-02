package egress

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"oasm-worker/internal/security"
)

// backendName is the SNI the test clients send: the httptest certificate
// covers example.com, while CONNECT must use localhost (literal loopback is
// denied by policy).
const backendName = "example.com"

type interceptEnv struct {
	srv     *Server
	runs    *RunCredentials
	sink    *eventSink
	backend *httptest.Server
	target  string // localhost:<backend port>
	caPool  *x509.CertPool
	ca      LeafSource
	mu      sync.Mutex
	logs    string
}

// startIntercept runs a TLS backend and a proxy that intercepts with a real
// interception CA and trusts the backend's certificate.
func startIntercept(t *testing.T, h http.Handler, backendTLS *tls.Config) *interceptEnv {
	t.Helper()
	env := &interceptEnv{backend: httptest.NewUnstartedServer(h), caPool: x509.NewCertPool()}
	env.backend.TLS = backendTLS
	env.backend.StartTLS()
	t.Cleanup(env.backend.Close)
	_, port, _ := net.SplitHostPort(env.backend.Listener.Addr().String())
	env.target = "localhost:" + port
	ca, err := security.NewInterceptionCA(time.Now)
	if err != nil {
		t.Fatal(err)
	}
	env.caPool.AppendCertsFromPEM(ca.CertPEM())
	env.ca = ca
	env.srv, env.runs, env.sink = startRunEgress(t, Options{Interceptor: ca, Logger: testLogger(func(format string, args ...any) {
		env.mu.Lock()
		defer env.mu.Unlock()
		env.logs += fmt.Sprintf(format, args...) + "\n"
	})})
	env.srv.upstreamRoots = x509.NewCertPool()
	env.srv.upstreamRoots.AddCert(env.backend.Certificate())
	return env
}

func (env *interceptEnv) token(t *testing.T, intercept bool) string {
	t.Helper()
	tok, revoke := env.runs.Issue("sess-mitm", intercept)
	t.Cleanup(revoke)
	return tok
}

// connectTunnel opens a CONNECT tunnel and returns the client end, with
// anything the upstream already sent still readable.
func connectTunnel(t *testing.T, srv *Server, tok, target string) net.Conn {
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
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT: %v %v", resp, err)
	}
	return &readerConn{Conn: c, r: br}
}

// handshake runs a TLS client over a fresh tunnel.
func (env *interceptEnv) handshake(t *testing.T, tok string, cfg *tls.Config) (*tls.Conn, error) {
	t.Helper()
	cfg.ServerName = backendName
	c := tls.Client(connectTunnel(t, env.srv, tok, env.target), cfg)
	return c, c.Handshake()
}

// wantUpstreamLeaf asserts the client talked TLS to the backend itself.
func (env *interceptEnv) wantUpstreamLeaf(t *testing.T, tok string, cfg *tls.Config) *tls.Conn {
	t.Helper()
	cfg.InsecureSkipVerify = true
	c, err := env.handshake(t, tok, cfg)
	if err != nil {
		t.Fatalf("passthrough handshake: %v", err)
	}
	if !bytes.Equal(c.ConnectionState().PeerCertificates[0].Raw, env.backend.Certificate().Raw) {
		t.Fatal("client got an interception leaf, want the upstream certificate")
	}
	return c
}

func (env *interceptEnv) inPassthrough() bool {
	host, port, _ := net.SplitHostPort(env.target)
	return env.srv.passthrough.has(host, port)
}

func (env *interceptEnv) client(tok string) *http.Client {
	c := proxyClient(env.srv, tok)
	tr := c.Transport.(*http.Transport)
	tr.DisableKeepAlives = false
	tr.TLSClientConfig = &tls.Config{RootCAs: env.caPool, ServerName: backendName}
	return c
}

func echoHandler(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	fmt.Fprintf(w, "got:%s", body)
}

func TestTunnelInterceptsHTTPS(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	req, _ := http.NewRequest(http.MethodGet, "https://"+env.target+"/a?token=x", strings.NewReader("hello"))
	tok := env.token(t, true)
	resp, err := env.client(tok).Do(req)
	if err != nil {
		t.Fatalf("intercepted GET: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "got:hello" {
		t.Fatalf("body = %q", body)
	}
	e := env.sink.next(t)
	if e.Method != http.MethodGet || e.Path != "/a?token=***" || e.StatusCode != 200 || !e.TLSIntercepted ||
		e.Scheme != "https" || e.Host != backendName || e.Outcome != OutcomeAllowed ||
		string(e.RequestBody) != "hello" || string(e.ResponseBody) != "got:hello" || e.ResponseBytes != 9 {
		t.Fatalf("intercepted event wrong: %+v", e)
	}
	env.sink.none(t) // the CONNECT row is replaced, not added to
	// The dropped tunnel row must not keep the run pending while the
	// keep-alive connection is still open.
	run, _ := env.runs.Lookup(tok)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if env.srv.rec.FlushRun(ctx, run.ID); ctx.Err() != nil {
		t.Fatal("run still has a pending event after the tunnel row was dropped")
	}
}

func TestTunnelInterceptKeepAlive(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	tok, revoke := env.runs.Issue("sess-ka", true)
	c, err := env.handshake(t, tok, &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	for _, path := range []string{"/one", "/two"} {
		fmt.Fprintf(c, "GET %s HTTP/1.1\r\nHost: %s\r\n\r\n", path, backendName)
		resp, err := http.ReadResponse(br, nil)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		if e := env.sink.next(t); e.Path != path || !e.TLSIntercepted || e.StatusCode != 200 {
			t.Fatalf("event for %s wrong: %+v", path, e)
		}
	}
	// A backgrounded child must not keep an intercepted connection either.
	revoke()
	if _, err := br.ReadByte(); err == nil {
		t.Fatal("revoking the run must close the intercepted connection")
	}
}

// An interim response must not be taken for the answer, or every later
// response on the connection is paired with the wrong request.
func TestTunnelInterceptInterimResponse(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusEarlyHints)
		fmt.Fprint(w, r.URL.Path)
	}), nil)
	client := env.client(env.token(t, true))
	for _, path := range []string{"/one", "/two"} {
		resp, err := client.Get("https://" + env.target + path)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if e := env.sink.next(t); string(body) != path || e.StatusCode != 200 || string(e.ResponseBody) != path {
			t.Fatalf("%s: body=%q event=%+v", path, body, e)
		}
	}
}

func TestTunnelUpstreamVerifyFailPassthrough(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	env.srv.upstreamRoots = x509.NewCertPool()
	c := env.wantUpstreamLeaf(t, env.token(t, true), &tls.Config{})
	fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", backendName)
	if _, err := io.ReadAll(c); err != nil {
		t.Fatal(err)
	}
	c.Close()
	if e := env.sink.next(t); e.Method != "" || e.TLSIntercepted || e.RequestBytes == 0 || e.ResponseBytes == 0 {
		t.Fatalf("want one opaque tunnel event, got %+v", e)
	}
	env.sink.none(t)
}

func TestTunnelServerFirstPassthrough(t *testing.T) {
	env := startIntercept(t, http.NotFoundHandler(), nil)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = c.Write([]byte("SSH-2.0-test\r\n"))
		line, _ := bufio.NewReader(c).ReadString('\n')
		_, _ = c.Write([]byte("echo:" + line))
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	br := bufio.NewReader(connectTunnel(t, env.srv, env.token(t, true), "localhost:"+port))
	if line, err := br.ReadString('\n'); err != nil || line != "SSH-2.0-test\r\n" {
		t.Fatalf("banner = %q err=%v", line, err)
	}
}

func TestTunnelH2OnlyPassthrough(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), &tls.Config{NextProtos: []string{"h2"}})
	c := env.wantUpstreamLeaf(t, env.token(t, true), &tls.Config{NextProtos: []string{"h2"}})
	if got := c.ConnectionState().NegotiatedProtocol; got != "h2" {
		t.Fatalf("NegotiatedProtocol = %q, want h2", got)
	}
}

func TestTunnelOldTLSPassthrough(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), &tls.Config{MinVersion: tls.VersionTLS10})
	c := env.wantUpstreamLeaf(t, env.token(t, true), &tls.Config{MinVersion: tls.VersionTLS10, MaxVersion: tls.VersionTLS11})
	if v := c.ConnectionState().Version; v > tls.VersionTLS11 {
		t.Fatalf("negotiated %#x, want TLS 1.1 or older", v)
	}
}

func TestTunnelClientRejectsCertAddsPassthrough(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	tok := env.token(t, true)
	if _, err := env.handshake(t, tok, &tls.Config{RootCAs: x509.NewCertPool(), MinVersion: tls.VersionTLS13}); err == nil {
		t.Fatal("a client without the interception CA must reject the leaf")
	}
	if e := env.sink.next(t); e.Error != "client rejected interception certificate" || e.TLSIntercepted {
		t.Fatalf("event = %+v", e)
	}
	env.mu.Lock()
	logs := env.logs
	env.mu.Unlock()
	if want := "egress tls passthrough host=" + env.target + " reason=client-rejected ttl=1h"; !strings.Contains(logs, want) {
		t.Fatalf("log must carry %q, got:\n%s", want, logs)
	}
	env.wantUpstreamLeaf(t, tok, &tls.Config{})
}

func TestTunnelNoInterceptWithoutRunFlag(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	env.wantUpstreamLeaf(t, env.token(t, false), &tls.Config{})
}

func TestTunnelUpgradeSplices(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, brw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = brw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhi")
		_ = brw.Flush()
		_, _ = io.Copy(c, brw)
	}), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(c, "GET /ws HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n", backendName)
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, nil)
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols || resp.Header.Get("Upgrade") != "websocket" {
		t.Fatalf("upgrade response: %v %v", resp, err)
	}
	if e := env.sink.next(t); e.StatusCode != 101 || e.Path != "/ws" || !e.TLSIntercepted {
		t.Fatalf("upgrade event wrong: %+v", e)
	}
	_, _ = c.Write([]byte("ping"))
	got := make([]byte, 6)
	if _, err := io.ReadFull(br, got); err != nil || string(got) != "hiping" {
		t.Fatalf("after upgrade got %q err=%v, want server bytes then the echo", got, err)
	}
	env.sink.none(t)
}

func TestPassthroughSetExpires(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var logged string
	s := newPassthroughSet(func() time.Time { return now }, func(format string, args ...any) {
		logged = fmt.Sprintf(format, args...)
	})
	if s.has("example.com", "443") {
		t.Fatal("empty set must not match")
	}
	s.add("Example.com", "443")
	if logged != "egress tls passthrough host=example.com:443 reason=client-rejected ttl=1h" {
		t.Fatalf("add logged %q", logged)
	}
	now = now.Add(time.Hour - time.Second)
	if !s.has("example.com", "443") || s.has("example.com", "8443") {
		t.Fatal("entry must match its own host:port until the TTL")
	}
	now = now.Add(time.Second)
	if s.has("example.com", "443") {
		t.Fatal("entry must be gone after 1 h")
	}
}

// The row's Host is the verified SNI; the authority the client actually
// asked for must be visible too, or a fronted request hides its real host.
func TestTunnelInterceptRecordsHostHeader(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprint(c, "GET / HTTP/1.1\r\nHost: other.example\r\nConnection: close\r\n\r\n")
	_, _ = io.ReadAll(c)
	e := env.sink.next(t)
	if e.Host != backendName || headerValue(e.RequestHeaders, "Host") != "other.example" {
		t.Fatalf("Host=%q headers=%v, want the SNI and a Host header other.example", e.Host, e.RequestHeaders)
	}
	env.mu.Lock()
	defer env.mu.Unlock()
	if want := "target=" + env.target + " sni=" + backendName + " host=other.example tls=intercepted"; !strings.Contains(env.logs, want) {
		t.Fatalf("log must carry %q, got:\n%s", want, env.logs)
	}
}

// With TLS 1.3 the server asks for a client certificate the proxy does not
// have; only the client can answer, so the tunnel must stay opaque.
func TestTunnelClientCertUpstreamPassthrough(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), &tls.Config{ClientAuth: tls.RequireAnyClientCert, MinVersion: tls.VersionTLS13})
	cert, err := env.ca.Leaf("client.example")
	if err != nil {
		t.Fatal(err)
	}
	c := env.wantUpstreamLeaf(t, env.token(t, true), &tls.Config{Certificates: []tls.Certificate{*cert}})
	fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", backendName)
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("request with a client certificate: %v %v", resp, err)
	}
}

// An unreadable request on a connection that already carried one is not a
// rejection, and must not be closed silently either; its bytes are decrypted
// plaintext and stay out of the log.
func TestTunnelInterceptUnreadableRequestIsLogged(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\n\r\n", backendName)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	env.sink.next(t)
	fmt.Fprint(c, "NOT-HTTP secret-token\r\n\r\n")
	if _, err := br.ReadByte(); err == nil {
		t.Fatal("the proxy must close a tunnel carrying an unreadable request")
	}
	env.sink.none(t)
	if env.inPassthrough() {
		t.Fatal("a failure after the first request must not add the host to the passthrough set")
	}
	env.mu.Lock()
	logs := env.logs
	env.mu.Unlock()
	if want := "egress intercepted request unreadable exec=agent-session=sess-mitm target=" + env.target + " sni=" + backendName + " err=malformed\n"; !strings.Contains(logs, want) || strings.Contains(logs, "secret-token") {
		t.Fatalf("log must carry %q and no decrypted bytes, got:\n%s", want, logs)
	}
}

// curl verifies the certificate after the handshake and then just closes:
// a connection that ends before its first request is a rejection too.
func TestTunnelClientClosesBeforeRequestAddsPassthrough(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	tok := env.token(t, true)
	c, err := env.handshake(t, tok, &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	_ = c.CloseWrite()
	_, _ = io.ReadAll(c)
	if e := env.sink.next(t); e.Error != errClientRejected.Error() || e.TLSIntercepted {
		t.Fatalf("want a tunnel row with the rejection, got %+v", e)
	}
	if !env.inPassthrough() {
		t.Fatal("a close before the first request must add the host to the passthrough set")
	}
	env.wantUpstreamLeaf(t, tok, &tls.Config{})
}

func TestTunnelClientClosesAfterRequestKeepsIntercepting(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\n\r\n", backendName)
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = c.CloseWrite()
	_, _ = io.ReadAll(br)
	if e := env.sink.next(t); e.Path != "/" || !e.TLSIntercepted {
		t.Fatalf("want the request row, got %+v", e)
	}
	env.sink.none(t)
	if env.inPassthrough() {
		t.Fatal("a close after a complete request must not add the host to the passthrough set")
	}
}

// Revoking the run closes the connection under the client, which never got
// to judge the certificate.
func TestTunnelRevokedBeforeRequestKeepsIntercepting(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	tok, revoke := env.runs.Issue("sess-rv", true)
	c, err := env.handshake(t, tok, &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	revoke()
	_, _ = io.ReadAll(c)
	if e := env.sink.next(t); e.Error == "" || e.Error == errClientRejected.Error() {
		t.Fatalf("want a tunnel row with the close error, got %+v", e)
	}
	if env.inPassthrough() {
		t.Fatal("a revoked run must not add the host to the passthrough set")
	}
}

// The redial after a failed upstream handshake is vetted again; a refusal
// there is a policy denial, not an upstream error.
func TestTunnelRedialBlockedIsDenied(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	env.srv.upstreamRoots = x509.NewCertPool()
	var dials atomic.Int32
	dial := env.srv.dial
	env.srv.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if dials.Add(1) > 1 {
			return nil, &blockedError{target: addr}
		}
		return dial(ctx, network, addr)
	}
	if _, err := env.handshake(t, env.token(t, true), &tls.Config{InsecureSkipVerify: true}); err == nil {
		t.Fatal("handshake must fail once the redial is blocked")
	}
	if e := env.sink.next(t); e.Outcome != OutcomeDenied || e.Error != "policy" {
		t.Fatalf("want a denied row, got %+v", e)
	}
}

// The proxy strips Expect before forwarding, so it must answer it itself or
// the client sits out its whole continue timeout before sending the body.
func TestTunnelInterceptExpectContinue(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	client := env.client(env.token(t, true))
	client.Transport.(*http.Transport).ExpectContinueTimeout = 5 * time.Second
	req, _ := http.NewRequest(http.MethodPost, "https://"+env.target+"/up", strings.NewReader("payload"))
	req.Header.Set("Expect", "100-continue")
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "got:payload" || time.Since(start) > 2*time.Second {
		t.Fatalf("body=%q after %v, want the upload done without waiting out the timeout", body, time.Since(start))
	}
}

// A server closing its idle keep-alive side must close the client's too, or
// the client sends its next request into a dead connection (a POST is not
// retried and fails).
func TestTunnelInterceptUpstreamIdleCloseReachesClient(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, brw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = brw.WriteString("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
		_ = brw.Flush()
		time.Sleep(100 * time.Millisecond)
		_ = conn.Close()
	}), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	fmt.Fprintf(c, "GET /one HTTP/1.1\r\nHost: %s\r\n\r\n", backendName)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, err = br.ReadByte()
	var ne net.Error
	if err == nil || (errors.As(err, &ne) && ne.Timeout()) {
		t.Fatalf("client must see the upstream close, got %v", err)
	}
}

// A client hanging up mid-download must stop the download, not leave the
// proxy draining the rest of the body.
func TestTunnelInterceptClientHangupStopsDownload(t *testing.T) {
	var sent atomic.Int64
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", fmt.Sprint(1<<30))
		buf := make([]byte, 32<<10)
		for {
			n, err := w.Write(buf)
			sent.Add(int64(n))
			if err != nil {
				return
			}
		}
	}), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(c, "GET /big HTTP/1.1\r\nHost: %s\r\n\r\n", backendName)
	if _, err := io.ReadFull(c, make([]byte, 64<<10)); err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	time.Sleep(300 * time.Millisecond)
	before := sent.Load()
	time.Sleep(300 * time.Millisecond)
	if grew := sent.Load() - before; grew > 4<<20 {
		t.Fatalf("upstream still sending %d bytes after the client hung up", grew)
	}
}

// core-api opens a session per command, so the passthrough entry must hold
// for the next session too, or the tool fails on every command.
func TestTunnelPassthroughIsWorkerWide(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	_ = c.CloseWrite()
	_, _ = io.ReadAll(c)
	env.sink.next(t)

	other, revoke := env.runs.Issue("sess-other", true)
	t.Cleanup(revoke)
	env.wantUpstreamLeaf(t, other, &tls.Config{}).Close()
}

// The policy holds for the name the client actually talks to, not only the
// CONNECT host: an SNI on the deny list is refused before any upstream TLS.
func TestTunnelInterceptDeniesSNI(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	env.srv.deny = []string{"blocked.test"}
	c := tls.Client(connectTunnel(t, env.srv, env.token(t, true), env.target), &tls.Config{RootCAs: env.caPool, ServerName: "blocked.test"})
	if err := c.Handshake(); err == nil {
		t.Fatal("handshake must fail for a denied SNI")
	}
	if e := env.sink.next(t); e.Outcome != OutcomeDenied {
		t.Fatalf("want a denied row, got %+v", e)
	}
}

func TestTunnelInterceptDeniesHostHeader(t *testing.T) {
	var hits atomic.Int32
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }), nil)
	env.srv.deny = []string{"blocked.test"}
	for _, host := range []string{"blocked.test", "blocked.test.", "BLOCKED.test.:443"} {
		c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\n\r\n", host)
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("Host %q: want 403, got %v %v", host, resp, err)
		}
		if e := env.sink.next(t); e.Outcome != OutcomeDenied || !e.TLSIntercepted {
			t.Fatalf("Host %q: want a denied intercepted row, got %+v", host, e)
		}
	}
	if hits.Load() != 0 {
		t.Fatal("a denied request must not reach the upstream")
	}
}

// rawClientHello returns the ClientHello record a Go client sends for
// serverName, with every occurrence of from replaced by to (same length):
// Go strips a trailing dot from SNI itself, other clients may not.
func rawClientHello(t *testing.T, serverName, from, to string) []byte {
	t.Helper()
	cl, sv := net.Pipe()
	defer sv.Close()
	go func() {
		_ = tls.Client(cl, &tls.Config{ServerName: serverName, InsecureSkipVerify: true}).Handshake()
		cl.Close()
	}()
	head := make([]byte, 5)
	if _, err := io.ReadFull(sv, head); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, int(head[3])<<8|int(head[4]))
	if _, err := io.ReadFull(sv, body); err != nil {
		t.Fatal(err)
	}
	return bytes.Replace(append(head, body...), []byte(from), []byte(to), -1)
}

// crypto/tls rejects an SNI with a trailing dot, so the SNI check cannot
// run on that hello; splicing it would let the name past the policy.
func TestTunnelInterceptDeniesUnparsableHello(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(echoHandler), nil)
	env.srv.deny = []string{"blocked.test"}
	c := connectTunnel(t, env.srv, env.token(t, true), env.target)
	if _, err := c.Write(rawClientHello(t, "blocked.testx", "blocked.testx", "blocked.test.")); err != nil {
		t.Fatal(err)
	}
	if e := env.sink.next(t); e.Outcome != OutcomeDenied {
		t.Fatalf("want a denied row, got %+v", e)
	}
}

// The passthrough key is the normalized host and port: the raw CONNECT text
// is unbounded (a zero-padded port dials the same target), so one session
// could fill memory with keys of any size.
func TestPassthroughKeyNormalized(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := newPassthroughSet(func() time.Time { return now }, func(string, ...any) {})
	s.add("Example.com.", strings.Repeat("0", 200_000)+"443")
	if !s.has("example.com", "443") {
		t.Fatal("padded port and trailing dot must map to example.com:443")
	}
	for k := range s.until {
		if len(k) > 300 {
			t.Fatalf("key of %d bytes stored", len(k))
		}
	}
	s.add(strings.Repeat("a", 300)+".test", "443")
	if len(s.until) != 1 {
		t.Fatal("a host longer than a DNS name must not be stored")
	}
}

// A run making many hosts fail on purpose must not grow the set without
// bound; expired entries go first, so live ones survive while there is room.
func TestPassthroughSetBounded(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := newPassthroughSet(func() time.Time { return now }, func(string, ...any) {})
	s.add("example.com", "443")
	now = now.Add(passthroughTTL)
	s.add("live.example", "443")
	for port := 1; len(s.until) < passthroughMax; port++ {
		s.add("203.0.113.1", strconv.Itoa(port))
	}
	s.add("203.0.113.2", "443")
	if len(s.until) != passthroughMax || !s.has("live.example", "443") || s.has("example.com", "443") {
		t.Fatalf("len=%d: the full set must drop expired entries before live ones", len(s.until))
	}
	s.add("203.0.113.3", "443")
	if len(s.until) > passthroughMax {
		t.Fatalf("set grew to %d entries", len(s.until))
	}
}

// forward strips the proxy credentials before the request leaves; the
// decrypted path must too, or the run token reaches the target.
func TestTunnelInterceptStripsProxyAuthorization(t *testing.T) {
	got := make(chan http.Header, 1)
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got <- r.Header.Clone() }), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: Basic c2VjcmV0\r\nProxy-Authenticate: x\r\n\r\n", backendName)
	if _, err := http.ReadResponse(bufio.NewReader(c), nil); err != nil {
		t.Fatal(err)
	}
	h := <-got
	if h.Get("Proxy-Authorization") != "" || h.Get("Proxy-Authenticate") != "" {
		t.Fatalf("upstream got proxy credentials: %v", h)
	}
}

// RFC 9110 forbids Content-Length on 1xx and 204; Response.Write adds
// "Content-Length: 0" to them when the request was a POST.
func TestTunnelInterceptNoContentLengthWithoutBody(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}), nil)
	c, err := env.handshake(t, env.token(t, true), &tls.Config{RootCAs: env.caPool})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(c, "POST / HTTP/1.1\r\nHost: %s\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\nhi", backendName)
	br := bufio.NewReader(c)
	var head strings.Builder
	for blank := 0; blank < 2; {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read: %v (so far %q)", err, head.String())
		}
		head.WriteString(line)
		if line == "\r\n" {
			blank++
		}
	}
	if !strings.HasPrefix(head.String(), "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\n") {
		t.Fatalf("unexpected responses %q", head.String())
	}
	if strings.Contains(strings.ToLower(head.String()), "content-length") {
		t.Fatalf("Content-Length on a bodiless response: %q", head.String())
	}
}

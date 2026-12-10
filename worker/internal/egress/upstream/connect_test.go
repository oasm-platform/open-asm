package upstream

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"io"
	"math/big"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	testProxyIP = netip.MustParseAddr("198.51.100.20")
	testTarget  = netip.MustParseAddrPort("203.0.113.7:443")
)

// fakeProxy listens on 127.0.0.1:0, runs serve for every accepted conn and
// returns a dialIP stub that always reaches it, recording the address asked.
type fakeProxy struct {
	ln     net.Listener
	mu     sync.Mutex
	dialed []string
}

func startFake(t *testing.T, serve func(net.Conn)) *fakeProxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				serve(c)
			}()
		}
	}()
	return &fakeProxy{ln: ln}
}

func (f *fakeProxy) dialIP(ctx context.Context, network, addr string) (net.Conn, error) {
	f.mu.Lock()
	f.dialed = append(f.dialed, addr)
	f.mu.Unlock()
	var d net.Dialer
	return d.DialContext(ctx, network, f.ln.Addr().String())
}

func ctxT(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// readConnect reads a CONNECT request header and returns its lines.
func readConnect(br *bufio.Reader) ([]string, error) {
	var lines []string
	for {
		l, err := br.ReadString('\n')
		if err != nil {
			return lines, err
		}
		l = strings.TrimRight(l, "\r\n")
		if l == "" {
			return lines, nil
		}
		lines = append(lines, l)
	}
}

func httpProxy(lines chan<- []string, response string, after func(net.Conn)) func(net.Conn) {
	return func(c net.Conn) {
		got, err := readConnect(bufio.NewReader(c))
		if lines != nil {
			lines <- got
		}
		if err != nil {
			return
		}
		_, _ = io.WriteString(c, response)
		if after != nil {
			after(c)
		}
	}
}

func TestConnectSendsIPAndAuth(t *testing.T) {
	lines := make(chan []string, 1)
	f := startFake(t, httpProxy(lines, "HTTP/1.1 200 Connection established\r\n\r\n", func(c net.Conn) {
		_, _ = io.Copy(c, c)
	}))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128, Username: "u", Password: "p"}
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()

	got := <-lines
	want := []string{"CONNECT 203.0.113.7:443 HTTP/1.1", "Host: 203.0.113.7:443", "Proxy-Authorization: Basic dTpw"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("request = %q, want %q", got, want)
	}
	if f.dialed[0] != "198.51.100.20:3128" {
		t.Errorf("dialed %q, want the vetted proxy IP and port", f.dialed[0])
	}

	// The tunnel carries bytes both ways and has no deadline left over.
	time.Sleep(50 * time.Millisecond)
	if _, err := io.WriteString(conn, "ping"); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4)
	if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("echo = %q, %v", buf, err)
	}
}

// The proxy's headers follow the credentials on the CONNECT, in order.
func TestConnectSendsHeaders(t *testing.T) {
	lines := make(chan []string, 1)
	f := startFake(t, httpProxy(lines, "HTTP/1.1 200 Connection established\r\n\r\n", nil))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128, Username: "u", Password: "p",
		Headers: []Header{{Name: "X-Session", Value: "s1"}, {Name: "Proxy-Country", Value: "vn"}}}
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	want := []string{"CONNECT 203.0.113.7:443 HTTP/1.1", "Host: 203.0.113.7:443", "Proxy-Authorization: Basic dTpw", "X-Session: s1", "Proxy-Country: vn"}
	if got := <-lines; strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("request = %q, want %q", got, want)
	}
}

func TestConnectWithoutCredsAndMappedTarget(t *testing.T) {
	lines := make(chan []string, 1)
	f := startFake(t, httpProxy(lines, "HTTP/1.1 200 OK\r\n\r\n", nil))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, netip.MustParseAddrPort("[::ffff:203.0.113.7]:80"), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	got := <-lines
	if strings.Join(got, "|") != "CONNECT 203.0.113.7:80 HTTP/1.1|Host: 203.0.113.7:80" {
		t.Errorf("request = %q", got)
	}

	conn, err = DialThrough(ctxT(t), f.dialIP, p, testProxyIP, netip.MustParseAddrPort("[2001:db8::7]:443"), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	if got := <-lines; got[0] != "CONNECT [2001:db8::7]:443 HTTP/1.1" {
		t.Errorf("request line = %q", got[0])
	}
}

func TestConnect407IsProxyAuth(t *testing.T) {
	f := startFake(t, httpProxy(nil, "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\n\r\n", nil))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128, Username: "user-407", Password: "wrong-pass"}
	_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	e := wantKind(t, err, ProxyAuth)
	if e.Status != 407 || e.ProxyID != "p1" || !e.ProxyLevel() {
		t.Errorf("err = %+v", e)
	}
	assertNoLeak(t, "407", err.Error(), p)
}

func TestConnect502IsTarget(t *testing.T) {
	f := startFake(t, httpProxy(nil, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n", nil))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	e := wantKind(t, err, Target)
	if e.Status != 502 || e.ProxyLevel() {
		t.Errorf("err = %+v", e)
	}
}

func TestConnectHugeHeaderIsProxyProtocol(t *testing.T) {
	huge := "HTTP/1.1 200 OK\r\nX-Pad: " + strings.Repeat("a", 20<<10) + "\r\n\r\n"
	f := startFake(t, httpProxy(nil, huge, nil))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	wantKind(t, err, ProxyProtocol)
}

func TestConnectGarbageIsProxyProtocol(t *testing.T) {
	f := startFake(t, httpProxy(nil, "SSH-2.0-OpenSSH\r\n\r\n", nil))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	wantKind(t, err, ProxyProtocol)
}

func TestConnectKeepsBufferedBytes(t *testing.T) {
	// A server-first protocol: the banner arrives in the same segment as the
	// 200, then more bytes follow later on the raw stream.
	f := startFake(t, httpProxy(nil, "HTTP/1.1 200 OK\r\n\r\nSSH-2.0-banner\r\n", func(c net.Conn) {
		time.Sleep(50 * time.Millisecond)
		_, _ = io.WriteString(c, "later")
	}))
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	got, err := io.ReadAll(conn)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "SSH-2.0-banner\r\nlater" {
		t.Errorf("tunnel bytes = %q", got)
	}
	if _, ok := conn.(interface{ CloseWrite() error }); !ok {
		t.Error("returned conn hides CloseWrite")
	}
}

// Ruling 8: once the CONNECT is written the proxy has accepted us and waits
// on the target; a blackholed target is the target's fault, not the proxy's.
func TestConnectTimeoutAfterRequestIsTarget(t *testing.T) {
	lines := make(chan []string, 2)
	f := startFake(t, func(c net.Conn) {
		br := bufio.NewReader(c)
		if l, err := readConnect(br); err == nil {
			lines <- l
		}
		_, _ = io.Copy(io.Discard, br)
	})
	p := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := DialThrough(ctx, f.dialIP, p, testProxyIP, testTarget, nil)
	if e := wantKind(t, err, Target); e.ProxyLevel() || e.ProxyID != "p1" {
		t.Errorf("err = %+v", e)
	}
	if time.Since(start) > 2*time.Second {
		t.Error("handshake ignored the context deadline")
	}
	<-lines

	// Cancellation without a deadline also aborts the wait.
	ctx2, cancel2 := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel2)
	_, err = DialThrough(ctx2, f.dialIP, p, testProxyIP, testTarget, nil)
	wantKind(t, err, Target)
}

// A TLS handshake the proxy never answers is the proxy's fault.
func TestHTTPSProxySilentHandshakeIsProxyUnreachable(t *testing.T) {
	f := startFake(t, func(c net.Conn) { _, _ = io.Copy(io.Discard, c) })
	p := Proxy{ID: "p1", Protocol: HTTPS, Host: "proxy.example.com", Port: 3128}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_, err := DialThrough(ctx, f.dialIP, p, testProxyIP, testTarget, x509.NewCertPool())
	wantKind(t, err, ProxyUnreachable)
}

// After a good handshake, an HTTPS proxy that never answers the CONNECT is
// waiting on the target.
func TestHTTPSProxyTimeoutAfterRequestIsTarget(t *testing.T) {
	cert, pool := testCert(t, "proxy.example.com")
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				_, _ = io.Copy(io.Discard, c)
			}()
		}
	}()
	dial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, ln.Addr().String())
	}
	p := Proxy{ID: "p1", Protocol: HTTPS, Host: "proxy.example.com", Port: 3128}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	_, err = DialThrough(ctx, dial, p, testProxyIP, testTarget, pool)
	wantKind(t, err, Target)
}

func TestDialFailureIsProxyUnreachable(t *testing.T) {
	refuse := func(context.Context, string, string) (net.Conn, error) {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: io.EOF}
	}
	p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080, Username: "dial-user", Password: "dial-pass"}
	_, err := DialThrough(ctxT(t), refuse, p, testProxyIP, testTarget, nil)
	wantKind(t, err, ProxyUnreachable)
	assertNoLeak(t, "dial", err.Error(), p)
}

func TestDialThroughRejectsInvalidInputs(t *testing.T) {
	never := func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("dialIP called for invalid input")
		return nil, nil
	}
	bad := Proxy{ID: "p1", Protocol: HTTP, Host: "127.0.0.1", Port: 3128}
	_, err := DialThrough(ctxT(t), never, bad, testProxyIP, testTarget, nil)
	wantKind(t, err, ProxyPolicy)

	good := Proxy{ID: "p1", Protocol: HTTP, Host: "proxy.example.com", Port: 3128}
	_, err = DialThrough(ctxT(t), never, good, netip.Addr{}, testTarget, nil)
	wantKind(t, err, ProxyPolicy)
	_, err = DialThrough(ctxT(t), never, good, netip.MustParseAddr("fe80::1%eth0"), testTarget, nil)
	wantKind(t, err, ProxyPolicy)
	_, err = DialThrough(ctxT(t), never, good, testProxyIP, netip.AddrPort{}, nil)
	wantKind(t, err, Target)
	_, err = DialThrough(ctxT(t), never, good, testProxyIP, netip.MustParseAddrPort("203.0.113.7:0"), nil)
	wantKind(t, err, Target)
}

// An id that fails validation must not be echoed into the error (it may be
// anything, including a log-forging string).
func TestDialThroughInvalidProxyHasNoID(t *testing.T) {
	never := func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("dialIP called for invalid proxy")
		return nil, nil
	}
	for name, p := range map[string]Proxy{
		"bad id":   {ID: "p1\nforged", Protocol: HTTP, Host: "proxy.example.com", Port: 3128},
		"bad host": {ID: "p1", Protocol: HTTP, Host: "127.0.0.1", Port: 3128},
	} {
		_, err := DialThrough(ctxT(t), never, p, testProxyIP, testTarget, nil)
		if e := wantKind(t, err, ProxyPolicy); e.ProxyID != "" {
			t.Errorf("%s: ProxyID = %q, want empty", name, e.ProxyID)
		}
	}
}

// Without a CloseWrite underneath, bufferedConn must say so: a nil would make
// splice believe the half-close happened and never close the conn.
func TestBufferedConnCloseWriteUnsupported(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	if err := (&bufferedConn{Conn: a}).CloseWrite(); !errors.Is(err, errors.ErrUnsupported) {
		t.Fatalf("CloseWrite = %v, want ErrUnsupported", err)
	}
}

// testCert issues a self-signed certificate for names (DNS or IP SANs).
func testCert(t *testing.T, names ...string) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "test proxy"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	for _, n := range names {
		if ip, err := netip.ParseAddr(n); err == nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip.AsSlice())
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, n)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, pool
}

func httpsProxy(t *testing.T, cert tls.Certificate, sni chan<- string) *fakeProxy {
	cfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		NextProtos:   []string{"http/1.1"},
		MinVersion:   tls.VersionTLS12,
		GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			select {
			case sni <- h.ServerName + "|" + strings.Join(h.SupportedProtos, ","):
			default:
			}
			return nil, nil
		},
	}
	inner := httpProxy(nil, "HTTP/1.1 200 OK\r\n\r\nhello", nil)
	return startFake(t, func(c net.Conn) {
		tc := tls.Server(c, cfg)
		if tc.Handshake() != nil {
			return
		}
		inner(tc)
	})
}

func TestHTTPSProxyVerifiesCert(t *testing.T) {
	cert, roots := testCert(t, "proxy.example.com")
	sni := make(chan string, 4)
	f := httpsProxy(t, cert, sni)
	p := Proxy{ID: "p1", Protocol: HTTPS, Host: "proxy.example.com", Port: 443, Username: "tls-user", Password: "tls-pass"}

	_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	wantKind(t, err, ProxyUnreachable)
	assertNoLeak(t, "tls", err.Error(), p)

	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, roots)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	buf := make([]byte, 5)
	if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "hello" {
		t.Fatalf("tunnel bytes = %q, %v", buf, err)
	}
	tc, ok := conn.(*tls.Conn)
	if !ok {
		if bc, ok2 := conn.(*bufferedConn); ok2 {
			tc, ok = bc.Conn.(*tls.Conn)
		}
	}
	if !ok {
		t.Fatalf("conn is %T, want TLS underneath", conn)
	}
	if v := tc.ConnectionState().Version; v < tls.VersionTLS12 {
		t.Errorf("TLS version %x", v)
	}
	if got := <-sni; got != "proxy.example.com|http/1.1" {
		t.Errorf("ClientHello = %q", got)
	}

	// A certificate for another name is refused even with the CA trusted.
	other, otherRoots := testCert(t, "other.example.com")
	f2 := httpsProxy(t, other, make(chan string, 4))
	_, err = DialThrough(ctxT(t), f2.dialIP, p, testProxyIP, testTarget, otherRoots)
	wantKind(t, err, ProxyUnreachable)
}

func TestHTTPSProxyIPLiteralUsesIPSAN(t *testing.T) {
	cert, roots := testCert(t, "198.51.100.20")
	f := httpsProxy(t, cert, make(chan string, 4))
	p := Proxy{ID: "p1", Protocol: HTTPS, Host: "198.51.100.20", Port: 443}
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, roots)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
}

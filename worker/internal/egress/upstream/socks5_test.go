package upstream

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"
)

type socksSeen struct {
	methods []byte
	user    string
	pass    string
	request []byte
}

// socksServer is a scripted RFC 1928/1929 server: it picks method, checks
// user/pass when method is 0x02, then answers CONNECT with reply.
func socksServer(seen chan<- socksSeen, method byte, wantUser, wantPass string, reply []byte, after func(net.Conn)) func(net.Conn) {
	return func(c net.Conn) {
		var s socksSeen
		defer func() { seen <- s }()
		hdr := make([]byte, 2)
		if _, err := io.ReadFull(c, hdr); err != nil || hdr[0] != 5 {
			return
		}
		s.methods = make([]byte, hdr[1])
		if _, err := io.ReadFull(c, s.methods); err != nil {
			return
		}
		_, _ = c.Write([]byte{5, method})
		if method == 0xFF {
			return
		}
		if method == 0x02 {
			b := make([]byte, 2)
			if _, err := io.ReadFull(c, b); err != nil || b[0] != 1 {
				return
			}
			u := make([]byte, b[1])
			_, _ = io.ReadFull(c, u)
			l := make([]byte, 1)
			_, _ = io.ReadFull(c, l)
			pw := make([]byte, l[0])
			_, _ = io.ReadFull(c, pw)
			s.user, s.pass = string(u), string(pw)
			if s.user != wantUser || s.pass != wantPass {
				_, _ = c.Write([]byte{1, 1})
				return
			}
			_, _ = c.Write([]byte{1, 0})
		}
		req := make([]byte, 4)
		if _, err := io.ReadFull(c, req); err != nil {
			return
		}
		n := map[byte]int{1: 4, 4: 16}[req[3]]
		rest := make([]byte, n+2)
		_, _ = io.ReadFull(c, rest)
		s.request = append(req, rest...)
		_, _ = c.Write(reply)
		if after != nil {
			after(c)
		}
	}
}

var okReplyV4 = []byte{5, 0, 0, 1, 198, 51, 100, 20, 0x1f, 0x90}

func TestSocks5Auth(t *testing.T) {
	seen := make(chan socksSeen, 1)
	f := startFake(t, socksServer(seen, 0x02, "user", "s3cret", okReplyV4, func(c net.Conn) {
		_, _ = io.Copy(c, c)
	}))
	p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080, Username: "user", Password: "s3cret"}
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4)
	if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("echo = %q, %v", buf, err)
	}
	_ = conn.Close()
	s := <-seen
	if !bytes.Equal(s.methods, []byte{0x00, 0x02}) {
		t.Errorf("methods = %x", s.methods)
	}
	if s.user != "user" || s.pass != "s3cret" {
		t.Errorf("auth = %q/%q", s.user, s.pass)
	}
	if want := []byte{5, 1, 0, 1, 203, 0, 113, 7, 0x01, 0xbb}; !bytes.Equal(s.request, want) {
		t.Errorf("request = %x, want %x", s.request, want)
	}

	// Wrong password: auth failure is proxy-level and names no credential.
	f2 := startFake(t, socksServer(make(chan socksSeen, 1), 0x02, "user", "other", okReplyV4, nil))
	_, err = DialThrough(ctxT(t), f2.dialIP, p, testProxyIP, testTarget, nil)
	e := wantKind(t, err, ProxyAuth)
	if !e.ProxyLevel() {
		t.Error("auth failure must be proxy-level")
	}
	assertNoLeak(t, "socks auth", err.Error(), p)
}

func TestSocks5NoAuthAndIPv6(t *testing.T) {
	seen := make(chan socksSeen, 1)
	f := startFake(t, socksServer(seen, 0x00, "", "", okReplyV4, nil))
	p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080}
	target := netip.MustParseAddrPort("[2001:db8::7]:8443")
	conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	s := <-seen
	if !bytes.Equal(s.methods, []byte{0x00}) {
		t.Errorf("methods = %x, want only no-auth without credentials", s.methods)
	}
	want := append([]byte{5, 1, 0, 4}, target.Addr().AsSlice()...)
	want = append(want, 0x20, 0xfb)
	if !bytes.Equal(s.request, want) {
		t.Errorf("request = %x, want %x", s.request, want)
	}

	// An IPv4-mapped target goes out as ATYP IPv4.
	conn, err = DialThrough(ctxT(t), f.dialIP, p, testProxyIP, netip.MustParseAddrPort("[::ffff:203.0.113.7]:443"), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	if s := <-seen; s.request[3] != 1 {
		t.Errorf("mapped target ATYP = %d, want 1", s.request[3])
	}
}

func TestSocks5ReplyBoundAddrTypes(t *testing.T) {
	replies := map[string][]byte{
		"ipv4":   okReplyV4,
		"ipv6":   append(append([]byte{5, 0, 0, 4}, netip.MustParseAddr("2001:db8::20").AsSlice()...), 0, 80),
		"domain": append(append([]byte{5, 0, 0, 3, 11}, "example.com"...), 0, 80),
		"empty":  {5, 0, 0, 3, 0, 0, 80},
	}
	for name, reply := range replies {
		f := startFake(t, socksServer(make(chan socksSeen, 1), 0x00, "", "", append(reply, "after"...), nil))
		p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080}
		conn, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		got, _ := io.ReadAll(conn)
		_ = conn.Close()
		if string(got) != "after" {
			t.Errorf("%s: tunnel bytes = %q, want the reply fully drained", name, got)
		}
	}
}

func TestSocks5ReplyMapping(t *testing.T) {
	cases := map[byte]Kind{
		0x01: ProxyUnreachable,
		0x02: Target, 0x03: Target, 0x04: Target, 0x05: Target, 0x06: Target,
		0x07: ProxyProtocol, 0x08: ProxyProtocol, 0x09: ProxyProtocol,
	}
	for rep, kind := range cases {
		f := startFake(t, socksServer(make(chan socksSeen, 1), 0x00, "", "", []byte{5, rep, 0, 1, 0, 0, 0, 0, 0, 0}, nil))
		p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080}
		_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
		e := wantKind(t, err, kind)
		if e.Status != int(rep) {
			t.Errorf("rep %#x: Status = %d", rep, e.Status)
		}
		wantLevel := rep == 0x01 || rep >= 0x07
		if e.ProxyLevel() != wantLevel {
			t.Errorf("rep %#x: ProxyLevel = %v, want %v", rep, e.ProxyLevel(), wantLevel)
		}
	}

	malformed := map[string][]byte{
		"bad version":  {4, 0, 0, 1, 0, 0, 0, 0, 0, 0},
		"bad atyp":     {5, 0, 0, 9, 0, 0, 0, 0, 0, 0},
		"truncated":    {5, 0, 0, 4, 1, 2},
		"short header": {5},
	}
	for name, reply := range malformed {
		f := startFake(t, socksServer(make(chan socksSeen, 1), 0x00, "", "", reply, nil))
		p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080}
		_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
		var ue *Error
		if !errors.As(err, &ue) || !ue.ProxyLevel() || ue.Kind == ProxyAuth {
			t.Errorf("%s: err = %v, want proxy-level protocol error", name, err)
		}
	}
}

func TestSocks5NoAcceptableMethodIsProxyAuth(t *testing.T) {
	for _, creds := range []bool{false, true} {
		f := startFake(t, socksServer(make(chan socksSeen, 1), 0xFF, "", "", nil, nil))
		p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080}
		if creds {
			p.Username, p.Password = "u", "p"
		}
		_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
		e := wantKind(t, err, ProxyAuth)
		if !e.ProxyLevel() {
			t.Error("no acceptable method must be proxy-level")
		}
	}

	// Server demands user/pass but we offered none: protocol violation.
	f := startFake(t, socksServer(make(chan socksSeen, 1), 0x02, "", "", nil, nil))
	p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080}
	_, err := DialThrough(ctxT(t), f.dialIP, p, testProxyIP, testTarget, nil)
	wantKind(t, err, ProxyProtocol)
}

func TestSocks5TimeoutAfterConnectRequestIsTarget(t *testing.T) {
	seen := make(chan socksSeen, 1)
	hang := func(c net.Conn) { _, _ = io.Copy(io.Discard, c) }
	f := startFake(t, socksServer(seen, 0x02, "u", "p", nil, hang))
	p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080, Username: "u", Password: "p"}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_, err := DialThrough(ctx, f.dialIP, p, testProxyIP, testTarget, nil)
	if e := wantKind(t, err, Target); e.ProxyLevel() {
		t.Errorf("err = %+v", e)
	}
}

// Silence before the CONNECT request (greeting, auth) stays the proxy's fault.
func TestSocks5SilentHandshakeIsProxyUnreachable(t *testing.T) {
	for name, serve := range map[string]func(net.Conn){
		"greeting": func(c net.Conn) { _, _ = io.Copy(io.Discard, c) },
		"auth": func(c net.Conn) {
			b := make([]byte, 4)
			_, _ = io.ReadFull(c, b)
			_, _ = c.Write([]byte{5, 0x02})
			_, _ = io.Copy(io.Discard, c)
		},
	} {
		f := startFake(t, serve)
		p := Proxy{ID: "p1", Protocol: SOCKS5, Host: "proxy.example.com", Port: 1080, Username: "u", Password: "p"}
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		_, err := DialThrough(ctx, f.dialIP, p, testProxyIP, testTarget, nil)
		cancel()
		if e := wantKind(t, err, ProxyUnreachable); !e.ProxyLevel() {
			t.Errorf("%s: err = %+v", name, e)
		}
	}
}

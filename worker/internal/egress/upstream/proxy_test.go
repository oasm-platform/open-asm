package upstream

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

func testProxy() Proxy {
	return Proxy{
		ID:       "p1",
		Name:     "one",
		Protocol: HTTP,
		Host:     "secret-proxy.example.com",
		Port:     3128,
		Username: "alice-user",
		Password: "hunter2-pass",
		Headers:  []Header{{Name: "X-Session", Value: "session-secret-1"}},
	}
}

func assertNoLeak(t *testing.T, label, s string, p Proxy) {
	t.Helper()
	secrets := []string{p.Host, p.Username, p.Password}
	for _, h := range p.Headers {
		secrets = append(secrets, h.Value)
	}
	for _, secret := range secrets {
		if secret != "" && strings.Contains(s, secret) {
			t.Errorf("%s leaks %q: %s", label, secret, s)
		}
	}
}

func TestProxyStringNeverLeaks(t *testing.T) {
	p := testProxy()
	type holder struct{ Upstream []Proxy }
	outs := map[string]string{
		"verbs":      fmt.Sprintf("%v %+v %#v %s", p, p, p, &p),
		"ptr verbs":  fmt.Sprintf("%v %+v %#v %s", &p, &p, &p, &p),
		"other":      fmt.Sprintf("%d %x %X %q %T %10.3s", p, p, &p, p, p, p),
		"slice":      fmt.Sprintf("%v %+v %#v", []Proxy{p}, []Proxy{p}, []Proxy{p}),
		"ptr slice":  fmt.Sprintf("%v %+v %#v", []*Proxy{&p}, []*Proxy{&p}, []*Proxy{&p}),
		"struct":     fmt.Sprintf("%v %+v %#v", holder{[]Proxy{p}}, &holder{[]Proxy{p}}, holder{[]Proxy{p}}),
		"map":        fmt.Sprintf("%v %#v", map[string]Proxy{"a": p}, map[string]Proxy{"a": p}),
		"println":    fmt.Sprintln(p, &p),
		"string":     p.String() + p.GoString(),
		"error wrap": fmt.Errorf("dial %v: %w", p, &Error{Kind: ProxyAuth, ProxyID: p.ID}).Error(),
	}
	for label, s := range outs {
		assertNoLeak(t, label, s, p)
		if !strings.Contains(s, "proxy p1") {
			t.Errorf("%s does not name the proxy id: %s", label, s)
		}
	}

	var buf bytes.Buffer
	for _, h := range []slog.Handler{slog.NewJSONHandler(&buf, nil), slog.NewTextHandler(&buf, nil)} {
		slog.New(h).Info("x", "proxy", p, "ptr", &p, "list", []Proxy{p})
	}
	assertNoLeak(t, "slog", buf.String(), p)

	type wrapper struct{ Upstream []Proxy }
	js, err := json.Marshal(wrapper{[]Proxy{p}})
	if err != nil {
		t.Fatal(err)
	}
	assertNoLeak(t, "json", string(js), p)

	for k := ProxyUnreachable; k <= Exhausted; k++ {
		e := &Error{Kind: k, ProxyID: p.ID, Status: 407}
		assertNoLeak(t, "error", e.Error(), p)
	}
}

func TestErrorFormat(t *testing.T) {
	cases := map[string]*Error{
		"upstream proxy p1: proxy auth status 407": {Kind: ProxyAuth, ProxyID: "p1", Status: 407},
		"upstream proxy p1: target status 502":     {Kind: Target, ProxyID: "p1", Status: 502},
		"upstream proxy p2: proxy unreachable":     {Kind: ProxyUnreachable, ProxyID: "p2"},
		"upstream proxy: exhausted":                {Kind: Exhausted},
	}
	for want, e := range cases {
		if got := e.Error(); got != want {
			t.Errorf("Error() = %q, want %q", got, want)
		}
	}
	for k, want := range map[Kind]bool{
		ProxyUnreachable: true, ProxyAuth: true, ProxyPolicy: true, ProxyProtocol: true,
		Target: false, Exhausted: false,
	} {
		if got := (&Error{Kind: k}).ProxyLevel(); got != want {
			t.Errorf("%v.ProxyLevel() = %v, want %v", k, got, want)
		}
	}
	for k, want := range map[Kind]string{ProxyUnreachable: "proxy_unreachable", ProxyAuth: "proxy_auth", Target: "target", Exhausted: "exhausted"} {
		if got := k.Token(); got != want {
			t.Errorf("%v.Token() = %q, want %q", k, got, want)
		}
	}
	var nilErr *Error
	if nilErr.ProxyLevel() {
		t.Error("nil *Error must not be proxy-level")
	}
}

func TestProxyValidateAccepts(t *testing.T) {
	ok := []Proxy{
		testProxy(),
		{ID: "p2", Protocol: SOCKS5, Host: "198.51.100.7", Port: 1080, Username: "u:x", Password: "p"},
		{ID: "p3", Protocol: HTTPS, Host: "2001:db8::1", Port: 443},
		{ID: "p4", Protocol: HTTP, Host: "10.0.0.5", Port: 65535},
		{ID: "p5", Protocol: HTTP, Host: "proxy.example.com.", Port: 1},
		{ID: "p6", Protocol: HTTP, Host: "x", Port: 1, Username: strings.Repeat("é", 127), Password: strings.Repeat("a", 255)},
		{ID: "p7", Protocol: HTTPS, Host: "x", Port: 1, Headers: []Header{{"X-Session", "a\tb"}, {"Proxy-Country", ""}, {"X-Long", strings.Repeat("é", 1024)}}},
		{ID: "p8", Protocol: HTTP, Host: "x", Port: 1, Headers: manyHeaders(20)},
	}
	for _, p := range ok {
		if err := p.Validate(); err != nil {
			t.Errorf("%s: Validate() = %v, want nil", p.ID, err)
		}
	}
}

func TestProxyValidateRejects(t *testing.T) {
	base := testProxy()
	cases := map[string]func(p *Proxy){
		"crlf host":          func(p *Proxy) { p.Host = "proxy.example.com\r\nX: y" },
		"user@host":          func(p *Proxy) { p.Host = "user@proxy.example.com" },
		"host:port":          func(p *Proxy) { p.Host = "proxy.example.com:8080" },
		"bracketed ipv6":     func(p *Proxy) { p.Host = "[2001:db8::1]" },
		"zone id":            func(p *Proxy) { p.Host = "fe80::1%eth0" },
		"loopback":           func(p *Proxy) { p.Host = "127.0.0.1" },
		"mapped loopback":    func(p *Proxy) { p.Host = "::ffff:127.0.0.1" },
		"ipv6 loopback":      func(p *Proxy) { p.Host = "::1" },
		"metadata ip":        func(p *Proxy) { p.Host = "169.254.169.254" },
		"multicast":          func(p *Proxy) { p.Host = "224.0.0.1" },
		"broadcast":          func(p *Proxy) { p.Host = "255.255.255.255" },
		"this network":       func(p *Proxy) { p.Host = "0.1.2.3" },
		"link-local v6":      func(p *Proxy) { p.Host = "fe80::1" },
		"localhost":          func(p *Proxy) { p.Host = "LocalHost." },
		"sub.localhost":      func(p *Proxy) { p.Host = "a.localhost" },
		"metadata name":      func(p *Proxy) { p.Host = "metadata.google.internal" },
		"instance-data":      func(p *Proxy) { p.Host = "instance-data" },
		"numeric final":      func(p *Proxy) { p.Host = "127.1" },
		"hex final":          func(p *Proxy) { p.Host = "foo.0x7f000001" },
		"decimal":            func(p *Proxy) { p.Host = "2130706433" },
		"empty host":         func(p *Proxy) { p.Host = "" },
		"dot only":           func(p *Proxy) { p.Host = "." },
		"empty label":        func(p *Proxy) { p.Host = "a..b" },
		"leading hyphen":     func(p *Proxy) { p.Host = "-a.example.com" },
		"label 64":           func(p *Proxy) { p.Host = strings.Repeat("a", 64) + ".com" },
		"host 254":           func(p *Proxy) { p.Host = strings.Repeat("a.", 127) + "a" },
		"kelvin":             func(p *Proxy) { p.Host = "Kexample.com" },
		"underscore":         func(p *Proxy) { p.Host = "a_b.example.com" },
		"port 0":             func(p *Proxy) { p.Port = 0 },
		"port 65536":         func(p *Proxy) { p.Port = 65536 },
		"password 256":       func(p *Proxy) { p.Password = strings.Repeat("a", 256) },
		"username 256":       func(p *Proxy) { p.Username = strings.Repeat("a", 256) },
		"username alone":     func(p *Proxy) { p.Password = "" },
		"password alone":     func(p *Proxy) { p.Username = "" },
		"ctl in username":    func(p *Proxy) { p.Username = "a\nb" },
		"del in password":    func(p *Proxy) { p.Password = "a\x7fb" },
		"invalid utf8":       func(p *Proxy) { p.Password = "a\xffb" },
		"colon http":         func(p *Proxy) { p.Username = "a:b" },
		"colon https":        func(p *Proxy) { p.Protocol = HTTPS; p.Username = "a:b" },
		"unknown protocol":   func(p *Proxy) { p.Protocol = "socks4" },
		"uppercase protocol": func(p *Proxy) { p.Protocol = "HTTP" },
		"empty id":           func(p *Proxy) { p.ID = "" },
		"ctl in id":          func(p *Proxy) { p.ID = "p1\nforged" },
		"headers on socks5":  func(p *Proxy) { p.Protocol = SOCKS5; p.Username = ""; p.Password = "" },
		"host header":        func(p *Proxy) { p.Headers = []Header{{"host", "hv-x"}} },
		"proxy-authz header": func(p *Proxy) { p.Headers = []Header{{"Proxy-Authorization", "hv-x"}} },
		"proxy-conn header":  func(p *Proxy) { p.Headers = []Header{{"Proxy-Connection", "hv-x"}} },
		"framing header":     func(p *Proxy) { p.Headers = []Header{{"Content-Length", "hv-0"}} },
		"hop-by-hop header":  func(p *Proxy) { p.Headers = []Header{{"Connection", "hv-x"}} },
		"bad header name":    func(p *Proxy) { p.Headers = []Header{{"Bad Name", "hv-x"}} },
		"empty header name":  func(p *Proxy) { p.Headers = []Header{{"", "hv-x"}} },
		"long header name":   func(p *Proxy) { p.Headers = []Header{{"X-" + strings.Repeat("a", 127), "hv-x"}} },
		"crlf header value":  func(p *Proxy) { p.Headers = []Header{{"X-A", "a\r\nInjected: 1"}} },
		"long header value":  func(p *Proxy) { p.Headers = []Header{{"X-A", strings.Repeat("a", 1025)}} },
		"bad utf8 value":     func(p *Proxy) { p.Headers = []Header{{"X-A", "a\xffb"}} },
		"repeated header":    func(p *Proxy) { p.Headers = []Header{{"X-A", "hv-1"}, {"x-a", "hv-2"}} },
		"21 headers":         func(p *Proxy) { p.Headers = manyHeaders(21) },
	}
	for name, mutate := range cases {
		p := base
		mutate(&p)
		err := p.Validate()
		if err == nil {
			t.Errorf("%s: Validate() = nil, want error", name)
			continue
		}
		assertNoLeak(t, name, err.Error(), p)
	}
}

func manyHeaders(n int) []Header {
	hs := make([]Header, n)
	for i := range hs {
		hs[i] = Header{Name: fmt.Sprintf("X-H%d", i), Value: fmt.Sprintf("hv-%d", i)}
	}
	return hs
}

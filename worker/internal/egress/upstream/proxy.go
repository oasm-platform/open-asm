// Package upstream dials through a workspace's upstream proxy (HTTP CONNECT,
// TLS + CONNECT, SOCKS5) on behalf of the egress proxy. Proxy addresses are
// tenant-controlled, so they are vetted by AddrPolicy before dialing, and
// nothing in this package ever renders a proxy host or credential into a
// string or error.
package upstream

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"unicode/utf8"

	"golang.org/x/net/http/httpguts"
)

type Protocol string

const (
	HTTP   Protocol = "http"
	HTTPS  Protocol = "https"
	SOCKS5 Protocol = "socks5"
)

// Limits shared with core-api (workspace-proxy.constants.ts).
const (
	hostMaxBytes      = 253
	credMaxBytes      = 255
	idMaxBytes        = 64
	headersMax        = 20
	headerNameMax     = 128
	headerValueMaxLen = 1024 // characters
)

// reservedHeaders are written by the worker (Host, Proxy-Authorization from
// the credentials), frame the request, or are hop-by-hop.
var reservedHeaders = map[string]bool{
	"Host": true, "Proxy-Authorization": true, "Proxy-Connection": true,
	"Content-Length": true, "Transfer-Encoding": true, "Connection": true,
	"Keep-Alive": true, "Te": true, "Trailer": true, "Upgrade": true, "Expect": true,
}

// Proxy is one upstream proxy of a workspace, as delivered sealed to the
// worker. Every formatting path (fmt verbs, slog) prints only its ID.
type Proxy struct {
	ID, Name string
	Protocol Protocol
	Host     string
	Port     int
	Username string
	Password string
	// Headers go on the CONNECT to an HTTP/HTTPS proxy.
	Headers []Header
}

// Header is one header the workspace set for its proxy.
type Header struct{ Name, Value string }

func (p Proxy) String() string   { return "proxy " + p.ID }
func (p Proxy) GoString() string { return p.String() }

// Format overrides every verb (%d and %x would otherwise print the fields).
// A value receiver puts it in the method set of Proxy and *Proxy, and fmt
// uses it for elements of slices, maps and exported struct fields too.
func (p Proxy) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, p.String()) }

// LogValue keeps slog from rendering the fields.
func (p Proxy) LogValue() slog.Value { return slog.StringValue(p.String()) }

// MarshalJSON covers what LogValue cannot: a Proxy inside a slice or struct
// handed to slog's JSON handler, or any other json.Marshal. Decoding is
// unaffected.
func (p Proxy) MarshalJSON() ([]byte, error) { return json.Marshal(p.String()) }

func (p Proxy) hasCredentials() bool { return p.Username != "" || p.Password != "" }

var (
	errID           = errors.New("upstream proxy: invalid id")
	errProtocol     = errors.New("upstream proxy: unsupported protocol")
	errHost         = errors.New("upstream proxy: invalid host")
	errPort         = errors.New("upstream proxy: port must be 1 to 65535")
	errCredPair     = errors.New("upstream proxy: username and password must be set together")
	errCredLength   = errors.New("upstream proxy: username and password must each be 1 to 255 bytes of UTF-8")
	errCredControl  = errors.New("upstream proxy: username and password must not contain control characters")
	errUserColon    = errors.New(`upstream proxy: username must not contain ":" for http and https proxies`)
	errHeadersSOCKS = errors.New("upstream proxy: socks5 proxies cannot send headers")
	errHeaders      = errors.New("upstream proxy: headers must be at most 20 distinct allowed HTTP header names with values of at most 1024 characters and no control characters")
)

// Validate applies the core-api save rules again (defense in depth). Errors
// never include the offending value.
func (p Proxy) Validate() error {
	if !validID(p.ID) {
		return errID
	}
	switch p.Protocol {
	case HTTP, HTTPS, SOCKS5:
	default:
		return errProtocol
	}
	if !acceptableHost(p.Host) {
		return errHost
	}
	if p.Port < 1 || p.Port > 65535 {
		return errPort
	}
	if err := p.validateCredentials(); err != nil {
		return err
	}
	return p.validateHeaders()
}

func (p Proxy) validateHeaders() error {
	if len(p.Headers) == 0 {
		return nil
	}
	if p.Protocol == SOCKS5 {
		return errHeadersSOCKS
	}
	if len(p.Headers) > headersMax {
		return errHeaders
	}
	seen := make(map[string]bool, len(p.Headers))
	for _, h := range p.Headers {
		name := http.CanonicalHeaderKey(h.Name)
		// ValidHeaderFieldValue refuses control characters but tab, which
		// would otherwise inject lines into the CONNECT request.
		if len(h.Name) > headerNameMax || !httpguts.ValidHeaderFieldName(h.Name) ||
			reservedHeaders[name] || seen[name] ||
			!utf8.ValidString(h.Value) || utf8.RuneCountInString(h.Value) > headerValueMaxLen ||
			!httpguts.ValidHeaderFieldValue(h.Value) {
			return errHeaders
		}
		seen[name] = true
	}
	return nil
}

func (p Proxy) validateCredentials() error {
	if (p.Username == "") != (p.Password == "") {
		return errCredPair
	}
	if p.Username == "" {
		return nil
	}
	for _, v := range []string{p.Username, p.Password} {
		if len(v) > credMaxBytes || !utf8.ValidString(v) {
			return errCredLength
		}
		// A control character would split the Proxy-Authorization header
		// or the SOCKS5 auth exchange.
		if strings.ContainsFunc(v, func(r rune) bool { return r <= 0x1f || r == 0x7f }) {
			return errCredControl
		}
	}
	// Basic auth is user:pass, so a colon in the username shifts the split.
	if p.Protocol != SOCKS5 && strings.Contains(p.Username, ":") {
		return errUserColon
	}
	return nil
}

// validID accepts the ids core-api issues (UUIDs) and nothing that could
// forge a log line.
func validID(id string) bool {
	if id == "" || len(id) > idMaxBytes {
		return false
	}
	for _, c := range []byte(id) {
		if !isAlnum(c) && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

var (
	blockedNames = []string{"localhost", "metadata.google.internal", "instance-data"}
	// IPv4 rules also match IPv4-mapped IPv6: addresses are unmapped first.
	blockedIPs = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("169.254.0.0/16"),
		netip.MustParsePrefix("224.0.0.0/4"),
		netip.MustParsePrefix("255.255.255.255/32"),
		netip.MustParsePrefix("::/96"), // ::, ::1 and IPv4-compatible ::a.b.c.d
		netip.MustParsePrefix("fe80::/10"),
		netip.MustParsePrefix("ff00::/8"),
	}
)

// acceptableHost mirrors core-api isAcceptableProxyHost: an RFC 1123 ASCII
// hostname or a bracketless IP literal without zone, not loopback,
// link-local, unspecified, multicast or a known metadata name.
func acceptableHost(host string) bool {
	if host == "" || len(host) > hostMaxBytes+1 {
		return false
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" {
			return false
		}
		ip = ip.Unmap()
		for _, pfx := range blockedIPs {
			if pfx.Contains(ip) {
				return false
			}
		}
		return true
	}
	for _, c := range []byte(host) {
		if !isAlnum(c) && c != '.' && c != '-' {
			return false
		}
	}
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	if name == "" || len(name) > hostMaxBytes {
		return false
	}
	labels := strings.Split(name, ".")
	for _, l := range labels {
		if !validLabel(l) {
			return false
		}
	}
	// inet_aton-style resolvers read a name ending in a numeric label as
	// IPv4 (127.1, 2130706433, 0x7f000001), so it could reach a blocked IP.
	if numericLabel(labels[len(labels)-1]) {
		return false
	}
	for _, b := range blockedNames {
		if name == b {
			return false
		}
	}
	return !strings.HasSuffix(name, ".localhost")
}

func validLabel(l string) bool {
	if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
		return false
	}
	return true // characters were checked by the caller
}

func numericLabel(l string) bool {
	if rest, ok := strings.CutPrefix(l, "0x"); ok {
		l = rest
		for _, c := range []byte(l) {
			if !isHex(c) {
				return false
			}
		}
		return true
	}
	for _, c := range []byte(l) {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func isAlnum(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func isHex(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f'
}

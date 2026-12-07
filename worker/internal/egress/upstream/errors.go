package upstream

import (
	"strconv"
	"strings"
)

// Kind classifies an upstream failure (Ruling 8): proxy-level kinds fail
// over to the next proxy and count toward its breaker; Target is the
// destination's answer relayed by a healthy proxy.
type Kind int

const (
	ProxyUnreachable Kind = iota // TCP/TLS failure, DNS failure, timeout before the proxy answered
	ProxyAuth                    // HTTP 407, SOCKS auth refused or no acceptable method
	ProxyPolicy                  // proxy address or config refused by the worker
	ProxyProtocol                // malformed or unsupported CONNECT/SOCKS reply
	Target                       // CONNECT non-2xx other than 407, SOCKS reply 0x02–0x06
	Exhausted                    // every proxy failed or has an open breaker
)

func (k Kind) String() string {
	switch k {
	case ProxyUnreachable:
		return "proxy unreachable"
	case ProxyAuth:
		return "proxy auth"
	case ProxyPolicy:
		return "proxy policy"
	case ProxyProtocol:
		return "proxy protocol"
	case Target:
		return "target"
	case Exhausted:
		return "exhausted"
	}
	return "kind " + strconv.Itoa(int(k))
}

// Token is the kind as one snake_case word (proxy_unreachable), so a
// key=value log parser keeps it whole.
func (k Kind) Token() string { return strings.ReplaceAll(k.String(), " ", "_") }

// Error is an upstream failure. It deliberately carries no cause: dialer,
// TLS and resolver errors embed the proxy host or address, and this error
// reaches logs and HTTP events.
type Error struct {
	Kind    Kind
	ProxyID string
	Status  int // HTTP status or SOCKS reply code, 0 when none
}

func (e *Error) Error() string {
	s := "upstream proxy"
	if e.ProxyID != "" {
		s += " " + e.ProxyID
	}
	s += ": " + e.Kind.String()
	if e.Status != 0 {
		s += " status " + strconv.Itoa(e.Status)
	}
	return s
}

// ProxyLevel reports whether the failure is the proxy's, so the caller
// fails over and records it against the proxy's breaker.
func (e *Error) ProxyLevel() bool {
	if e == nil {
		return false
	}
	switch e.Kind {
	case ProxyUnreachable, ProxyAuth, ProxyPolicy, ProxyProtocol:
		return true
	}
	return false
}

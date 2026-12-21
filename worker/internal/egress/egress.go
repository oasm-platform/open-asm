package egress

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"time"

	"oasm-worker/internal/egress/upstream"
)

// Logger receives egress proxy lifecycle log lines (proxy dials, denials,
// byte counts). Any worker Logger (Info/Warning) satisfies it structurally.
// A nil logger disables logging (safe).
type Logger interface {
	Info(msg string, args ...any)
	Warning(msg string, args ...any)
}

// AuthFunc validates one proxy credential and returns the execution label
// for log lines. Constant-time comparison is the caller's job.
type AuthFunc func(token string) (label string, ok bool)

// Options tunes the egress listener.
type Options struct {
	DenyHosts   []string
	Allow       []netip.Prefix // non-public ranges the operator allows (WORKER_EGRESS_ALLOW)
	DialTimeout time.Duration
	Logger      Logger
	// Runs accepts per-command tokens of agent remote commands (HTTP only).
	// nil: only execution tokens via auth.
	Runs *RunCredentials
	// Recorder receives an HTTPEvent per request made with a Runs token.
	// nil: nothing is recorded.
	Recorder *Recorder
	// Interceptor mints the certificates presented to runs that opted into
	// HTTPS interception. nil: tunnels are never decrypted.
	Interceptor LeafSource
	// Routes returns the route of an execution label. nil: every execution
	// dials direct. Otherwise a label without a route is denied.
	Routes func(label string) (Route, bool)
	// UpstreamPolicy vets the addresses an upstream proxy host resolves to.
	UpstreamPolicy upstream.AddrPolicy
}

// Server is the worker-local egress proxy: one listener carrying HTTP
// forwarding (+CONNECT tunnels) and SOCKS5, told apart by sniffing the
// first client byte (0x05 = SOCKS5, else HTTP). It binds all interfaces
// like the connector gRPC server and is never published to the host.
type Server struct {
	lis    net.Listener
	auth   AuthFunc
	runs   *RunCredentials
	rec    *Recorder
	deny   []string
	allow  []netip.Prefix
	dialTO time.Duration
	logger Logger
	proxy  *httpProxy
	dial   func(ctx context.Context, network, addr string) (net.Conn, error)
	lookup func(ctx context.Context, host string) ([]string, error)
	// dialIP opens the TCP connection to one already-vetted IP:port. A
	// field (not a direct dialRaw call) so tests can observe which resolved
	// addresses dialVetted actually attempts.
	dialIP func(ctx context.Context, network, addr string) (net.Conn, error)

	interceptor LeafSource
	passthrough *passthroughSet
	// upstreamRoots verifies intercepted upstreams; nil (always, outside
	// tests) means the system roots.
	upstreamRoots *x509.CertPool

	routes         func(label string) (Route, bool)
	upstreamPolicy upstream.AddrPolicy
	breaker        *breaker
	routeStates    *routeStates
	attemptTO      time.Duration // upstreamAttemptTimeout; shorter in tests
	// proxyRoots verifies HTTPS upstream proxies; nil (always, outside
	// tests) means the system roots.
	proxyRoots *x509.CertPool
}

// NewServer creates the egress listener on addr (e.g. ":26277").
func NewServer(addr string, auth AuthFunc, opts Options) (*Server, error) {
	if auth == nil {
		return nil, fmt.Errorf("egress: auth must not be nil")
	}
	lis, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("egress: listen %s: %w", addr, err)
	}
	to := opts.DialTimeout
	if to == 0 {
		to = 10 * time.Second
	}
	s := &Server{lis: lis, auth: auth, runs: opts.Runs, rec: opts.Recorder, deny: opts.DenyHosts, allow: opts.Allow, dialTO: to, logger: opts.Logger}
	s.dial = s.dialVetted
	s.lookup = net.DefaultResolver.LookupHost
	s.dialIP = s.dialRaw
	s.interceptor = opts.Interceptor
	s.routes = opts.Routes
	s.upstreamPolicy = opts.UpstreamPolicy
	s.breaker = newBreaker(time.Now)
	s.routeStates = newRouteStates(time.Now)
	s.attemptTO = upstreamAttemptTimeout
	s.passthrough = newPassthroughSet(time.Now, s.logWarning)
	s.proxy = newHTTPProxy(s)
	return s, nil
}

func (s *Server) logInfo(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Info(msg, args...)
	}
}

func (s *Server) logWarning(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Warning(msg, args...)
	}
}

// Addr returns the listener address (useful with ":0" for a random port).
func (s *Server) Addr() net.Addr { return s.lis.Addr() }

// Port returns the TCP port the listener actually bound.
func (s *Server) Port() int {
	if a, ok := s.lis.Addr().(*net.TCPAddr); ok {
		return a.Port
	}
	return 0
}

// Close stops the listener immediately.
func (s *Server) Close() error { return s.lis.Close() }

// Serve accepts connections until ctx is cancelled or the listener closes.
// A ctx shutdown returns nil; any other accept failure returns the error so
// the caller can log it (a silent nil hides a dead listener).
func (s *Server) Serve(ctx context.Context) error {
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	go func() {
		<-ctx.Done()
		_ = s.lis.Close()
	}()
	for {
		conn, err := s.lis.Accept()
		if err != nil {
			if context.Cause(ctx) != nil {
				return nil
			}
			select {
			case <-ctx.Done():
				return nil
			default:
				var ne net.Error
				if errors.As(err, &ne) && ne.Timeout() {
					continue
				}
				return fmt.Errorf("egress: accept: %w", err)
			}
		}
		go s.route(conn)
	}
}

func (s *Server) route(conn net.Conn) {
	var one [1]byte
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	n, err := io.ReadFull(conn, one[:])
	_ = conn.SetReadDeadline(time.Time{})
	if err != nil || n != 1 {
		_ = conn.Close()
		return
	}
	if one[0] == 0x05 {
		s.serveSocks(&peekedConn{Conn: conn, peeked: one[:]})
		return
	}
	s.proxy.serveConn(&peekedConn{Conn: conn, peeked: one[:]})
}

// dialVetted dials a target that passed vetTarget under the operator
// allowlist.
func (s *Server) dialVetted(ctx context.Context, network, addr string) (net.Conn, error) {
	return s.dialAllowing(ctx, network, addr, s.allow)
}

// dialAllowing dials a target that passed vetTarget with allow, trying each
// allowed address in answer order.
func (s *Server) dialAllowing(ctx context.Context, network, addr string, allow []netip.Prefix) (net.Conn, error) {
	ips, port, err := s.vetTarget(ctx, addr, allow)
	if err != nil {
		return nil, err
	}
	// A vetted address that fails to connect (closed/filtered port) is an
	// upstream error, not a denial.
	var dialErr error
	for _, ip := range ips {
		c, err := s.dialIP(ctx, network, net.JoinHostPort(ip, port))
		if err == nil {
			return c, nil
		}
		dialErr = err
	}
	return nil, dialErr
}

// vetTarget applies the egress policy to addr and returns the addresses it
// may be dialed at (never empty) and its port: literal deny check first,
// then resolve-then-check so a rebound name is refused at the dialed
// address. Both the direct and the upstream path dial only these. The
// resolver is the lookup field (net.DefaultResolver.LookupHost in
// production, injectable in tests) so DNS rebinding stays covered. allow is
// the non-public ranges this dial may reach: s.allow, or nil for a
// public-only route.
func (s *Server) vetTarget(ctx context.Context, addr string, allow []netip.Prefix) (ips []string, port string, err error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, "", err
	}
	if denyTarget(host, s.deny, allow) {
		return nil, "", &blockedError{target: addr}
	}
	// LookupHost returns an IP literal as-is, so literals are vetted below too.
	addrs, err := s.lookup(ctx, host)
	if err != nil {
		return nil, "", err
	}
	// A deny host's address is unknown when it fails to resolve, so any
	// allowlisted private address could be it: fail closed to public targets.
	denied, resolved := s.deniedAddrs(ctx)
	if !resolved {
		allow = nil
	}
	for _, a := range addrs {
		if ip, err := netip.ParseAddr(a); err == nil && allowedAddr(ip, allow) && !denied[ip.Unmap().WithZone("")] {
			ips = append(ips, a)
		}
	}
	if len(ips) == 0 {
		return nil, "", &blockedError{target: addr}
	}
	return ips, port, nil
}

// deniedAddrs resolves DenyHosts to the non-public addresses they name: a
// name-only check misses the same host reached by its IP, by another name,
// or through SOCKS5, whose library resolves the name itself and dials the
// IP. Only non-public addresses count: those are reachable solely through an
// operator allowlist, while a public deny host (a CDN-fronted core-api)
// shares its IPs with unrelated targets and is reachable from anywhere
// anyway. Resolved on every dial because a compose service gets a new IP
// when its container is recreated. resolved is false when a deny name failed
// to resolve.
func (s *Server) deniedAddrs(ctx context.Context) (denied map[netip.Addr]bool, resolved bool) {
	denied, resolved = make(map[netip.Addr]bool), true
	for _, d := range s.deny {
		d = strings.Trim(d, "[]")
		if d == "" {
			continue
		}
		addrs, err := s.lookup(ctx, d)
		if err != nil {
			resolved = false
			continue
		}
		for _, a := range addrs {
			if ip, err := netip.ParseAddr(a); err == nil && !IsPublicAddr(ip) {
				denied[ip.Unmap().WithZone("")] = true
			}
		}
	}
	return denied, resolved
}

func (s *Server) dialRaw(ctx context.Context, network, addr string) (net.Conn, error) {
	d := &net.Dialer{Timeout: s.dialTO}
	return d.DialContext(ctx, network, addr)
}

// blockedError is a dial refused by egress policy; reason is the log
// token, "policy" when empty.
type blockedError struct{ target, reason string }

func (e *blockedError) Error() string { return "egress denied: " + e.target }

func (e *blockedError) why() string {
	if e.reason == "" {
		return "policy"
	}
	return e.reason
}

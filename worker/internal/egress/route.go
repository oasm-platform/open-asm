package egress

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"oasm-worker/internal/egress/upstream"
)

const (
	upstreamAttemptTimeout   = 5 * time.Second
	maxUpstreamDialsPerRoute = 64
	maxRouteStates           = 10_000
	routeStateIdle           = 10 * time.Minute
)

// Route is how one execution's connections leave the worker: direct when
// Upstream is empty, else through one of its workspace's upstream proxies.
// Upstream stays an exported field so fmt reaches Proxy.Format (credentials
// never print); still, never log a Route.
type Route struct {
	Upstream    []upstream.Proxy
	WorkspaceID string
	// PublicOnly ignores the operator allowlist (WORKER_EGRESS_ALLOW): the
	// execution reaches public addresses only (agent browser sessions on a
	// sandboxed worker).
	PublicOnly bool
}

// routeState is the per-execution round-robin position and the bound on
// its concurrent upstream dials.
type routeState struct {
	next atomic.Uint64
	sem  chan struct{}
	used time.Time // guarded by routeStates.mu
}

// routeStates holds routeState by execution label. Labels are unique per
// execution and never announced as finished, so idle entries are evicted.
type routeStates struct {
	mu  sync.Mutex
	now func() time.Time
	m   map[string]*routeState
}

func newRouteStates(now func() time.Time) *routeStates {
	return &routeStates{now: now, m: map[string]*routeState{}}
}

func (r *routeStates) get(label string) *routeState {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	st := r.m[label]
	if st == nil {
		if len(r.m) >= maxRouteStates {
			r.evict(now)
		}
		st = &routeState{sem: make(chan struct{}, maxUpstreamDialsPerRoute)}
		r.m[label] = st
	}
	st.used = now
	return st
}

// evict drops states with no dial in flight: those idle for routeStateIdle,
// else the least recently used one.
func (r *routeStates) evict(now time.Time) {
	var oldestKey string
	var oldest time.Time
	for k, st := range r.m {
		if len(st.sem) > 0 {
			continue
		}
		if now.Sub(st.used) >= routeStateIdle {
			delete(r.m, k)
			continue
		}
		if oldestKey == "" || st.used.Before(oldest) {
			oldestKey, oldest = k, st.used
		}
	}
	if len(r.m) >= maxRouteStates && oldestKey != "" {
		delete(r.m, oldestKey)
	}
}

// dialFor is the only dial path of proxied traffic: it sends a connection
// where its identity's route says, and never direct when the route names
// upstream proxies.
func (s *Server) dialFor(ctx context.Context, id identity, network, addr string) (net.Conn, error) {
	// Agent host commands: core-api refuses them for proxy workspaces (Ruling 9).
	if id.run != nil || s.routes == nil {
		return s.dial(ctx, network, addr)
	}
	rt, ok := s.routes(id.label)
	if !ok {
		return nil, &blockedError{target: addr, reason: "no-route"}
	}
	if len(rt.Upstream) == 0 {
		if rt.PublicOnly {
			return s.dialAllowing(ctx, network, addr, nil)
		}
		return s.dial(ctx, network, addr)
	}
	return s.dialUpstream(ctx, id.label, rt, network, addr)
}

// allowFor is the operator allowlist, or none for a public-only route.
func (s *Server) allowFor(rt Route) []netip.Prefix {
	if rt.PublicOnly {
		return nil
	}
	return s.allow
}

// deniedFor is the early name check of a request by id, with the allowlist
// dialFor would use for its route. Without a route the operator's applies:
// dialFor then refuses with reason no-route.
func (s *Server) deniedFor(id identity, host string) bool {
	allow := s.allow
	if id.run == nil && s.routes != nil {
		if rt, ok := s.routes(id.label); ok {
			allow = s.allowFor(rt)
		}
	}
	return denyTarget(host, s.deny, allow)
}

// logDialFailure writes the one log line of a failed dialFor: a denial with
// its reason, or a plain dial error. Upstream failures were already logged
// by dialUpstream, with the vetted IP and the proxy id.
func (s *Server) logDialFailure(label, method, target string, err error) {
	var be *blockedError
	if errors.As(err, &be) {
		s.logWarning("egress deny exec=%s method=%s target=%s reason=%s", label, method, target, be.why())
		return
	}
	var ue *upstream.Error
	if !errors.As(err, &ue) {
		s.logWarning("egress upstream error exec=%s method=%s target=%s err=%v", label, method, target, err)
	}
}

func (s *Server) dialUpstream(ctx context.Context, label string, rt Route, network, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, s.dialTO)
	defer cancel()
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, &blockedError{target: addr}
	}
	ips, port, err := s.vetTarget(ctx, addr, s.allowFor(rt))
	if err != nil {
		return nil, err
	}
	// The upstream gets the vetted IP, never the name (Ruling 6).
	ip, err := netip.ParseAddr(ips[0])
	if err != nil {
		return nil, &blockedError{target: addr}
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return nil, s.upstreamFailed(label, &upstream.Error{Kind: upstream.Target}, addr)
	}
	target := netip.AddrPortFrom(ip, uint16(n))

	st := s.routeStates.get(label)
	select {
	case st.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, s.upstreamFailed(label, &upstream.Error{Kind: upstream.Exhausted}, target.String())
	}
	defer func() { <-st.sem }()

	for _, p := range s.upstreamOrder(rt, st) {
		if ctx.Err() != nil {
			break
		}
		key := rt.WorkspaceID + "/" + p.ID
		c, err := s.upstreamAttempt(ctx, p, target)
		if err == nil {
			s.breaker.success(key)
			return c, nil
		}
		var ue *upstream.Error
		if !errors.As(err, &ue) {
			ue = &upstream.Error{Kind: upstream.ProxyUnreachable}
		}
		if !ue.ProxyLevel() {
			// The proxy answered for the target (refused, or blackholed
			// past the request): the next one would do the same, and the
			// breaker only counts the proxy's own faults.
			return nil, s.upstreamFailed(label, ue, target.String())
		}
		s.logUpstream(label, ue, target.String())
		if ctx.Err() != nil {
			// This dial's budget ran out (semaphore queue, target DNS,
			// earlier attempts): that says nothing about the proxy.
			break
		}
		s.breaker.failure(key)
	}
	return nil, s.upstreamFailed(label, &upstream.Error{Kind: upstream.Exhausted}, target.String())
}

// upstreamOrder is the route's proxies starting at the next round-robin
// position, without those whose breaker is open; when every breaker is
// open, the one closing soonest still gets one try.
func (s *Server) upstreamOrder(rt Route, st *routeState) []upstream.Proxy {
	n := len(rt.Upstream)
	start := int(st.next.Add(1)-1) % n
	out := make([]upstream.Proxy, 0, n)
	var soonest upstream.Proxy
	var soonestAt time.Time
	for i := range n {
		p := rt.Upstream[(start+i)%n]
		until := s.breaker.openUntil(rt.WorkspaceID + "/" + p.ID)
		if until.IsZero() {
			out = append(out, p)
			continue
		}
		if soonestAt.IsZero() || until.Before(soonestAt) {
			soonest, soonestAt = p, until
		}
	}
	if len(out) == 0 {
		out = append(out, soonest)
	}
	return out
}

// upstreamAttempt dials target through p within upstreamAttemptTimeout (ctx
// carries the whole-dial budget). Every error is an *upstream.Error.
func (s *Server) upstreamAttempt(ctx context.Context, p upstream.Proxy, target netip.AddrPort) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, s.attemptTO)
	defer cancel()
	// An invalid proxy's id is not echoed: it could be anything.
	if p.Validate() != nil {
		return nil, &upstream.Error{Kind: upstream.ProxyPolicy}
	}
	ips, err := s.upstreamPolicy.Resolve(ctx, s.lookup, p.Host)
	if err != nil {
		var ue *upstream.Error
		if !errors.As(err, &ue) {
			return nil, &upstream.Error{Kind: upstream.ProxyUnreachable, ProxyID: p.ID}
		}
		return nil, &upstream.Error{Kind: ue.Kind, ProxyID: p.ID, Status: ue.Status}
	}
	return upstream.DialThrough(ctx, s.dialIP, p, ips[0], target, s.proxyRoots)
}

// logUpstream logs ue: kind and proxy id only, never the proxy's host or
// credentials.
func (s *Server) logUpstream(label string, ue *upstream.Error, target string) {
	s.logWarning("egress upstream exec=%s proxy=%s kind=%s target=%s", label, ue.ProxyID, ue.Kind.Token(), target)
}

// upstreamFailed logs ue and returns it for the caller's response and HTTP
// event; the caller does not log it again (logDialFailure).
func (s *Server) upstreamFailed(label string, ue *upstream.Error, target string) error {
	s.logUpstream(label, ue, target)
	return ue
}

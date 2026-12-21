package execution

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"

	"oasm-worker/internal/egress/upstream"
)

// Route is how one execution's egress leaves the worker: through Upstream in
// order, or direct when Upstream is empty. The egress proxy denies any
// connection whose execution has no Route, so a route must never outlive its
// execution (a warm container would otherwise keep the previous tenant's
// proxies). Never log a Route: only the exported Upstream field keeps the
// proxies' credential redaction.
type Route struct {
	Upstream    []upstream.Proxy
	WorkspaceID string
	PublicOnly  bool // ignore WORKER_EGRESS_ALLOW: public addresses only
}

// setRoute registers id's route from its spec. Called before the container
// exists, so the container's first connection finds it.
func (m *Manager) setRoute(id string, spec JobSpec) {
	r := Route{Upstream: slices.Clone(spec.Upstream), WorkspaceID: spec.WorkspaceID, PublicOnly: spec.PublicOnly}
	m.routeMu.Lock()
	m.routes[id] = r
	m.routeMu.Unlock()
}

func (m *Manager) deleteRoutes(ids ...string) {
	m.routeMu.Lock()
	for _, id := range ids {
		delete(m.routes, id)
	}
	m.routeMu.Unlock()
}

// RouteFor returns the route of the execution a proxy label (ProxyAuth's
// result) names. It takes only routeMu, never mu or tokenMu, so it cannot
// join the ProxyAuth lock-order problem. The returned Upstream is a copy.
func (m *Manager) RouteFor(label string) (Route, bool) {
	m.routeMu.RLock()
	r, ok := m.routes[label]
	m.routeMu.RUnlock()
	if !ok {
		return Route{}, false
	}
	r.Upstream = slices.Clone(r.Upstream)
	return r, true
}

// fingerprintKey keys routeFingerprint. It is random per process and never
// leaves it, so a fingerprint only ever answers "same route as in this
// process" and cannot be used to test guesses at the credentials.
var fingerprintKey = func() []byte {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic("execution: no randomness for route fingerprints: " + err.Error())
	}
	return key
}()

// routeFingerprint identifies a route for warm-pool reuse: "" for direct,
// else an HMAC-SHA256 over the proxies sorted by id (id, protocol, host,
// port, credentials and CONNECT headers, in order). The egress proxy checks
// the route only when a tunnel is dialled, so a connector's keep-alive
// tunnels outlive its job; a container is handed only to a job whose route
// would dial the same tunnels. Order is ignored: it only moves the
// round-robin start.
func routeFingerprint(proxies []upstream.Proxy) string {
	if len(proxies) == 0 {
		return ""
	}
	sorted := slices.Clone(proxies)
	slices.SortFunc(sorted, func(a, b upstream.Proxy) int { return strings.Compare(a.ID, b.ID) })
	h := hmac.New(sha256.New, fingerprintKey)
	for _, p := range sorted {
		secrets := []string{p.Username, p.Password}
		for _, hd := range p.Headers {
			secrets = append(secrets, hd.Name, hd.Value)
		}
		h.Write(lengthPrefixed(p.ID, string(p.Protocol), p.Host, strconv.Itoa(p.Port)))
		// The count delimits the variable-length secrets group.
		h.Write(lengthPrefixed(append([]string{strconv.Itoa(len(secrets))}, secrets...)...))
	}
	return hex.EncodeToString(h.Sum(nil))
}

// lengthPrefixed joins fields unambiguously ("ab"+"c" != "a"+"bc").
func lengthPrefixed(fields ...string) []byte {
	var b []byte
	for _, f := range fields {
		b = strconv.AppendInt(b, int64(len(f)), 10)
		b = append(b, ':')
		b = append(b, f...)
	}
	return b
}

// gcEgressRoutes drops every route whose execution is no longer tracked: a
// backstop for any teardown path that missed its delete.
func (m *Manager) gcEgressRoutes(live map[string]bool) {
	m.routeMu.Lock()
	for id := range m.routes {
		if !live[id] {
			delete(m.routes, id)
		}
	}
	m.routeMu.Unlock()
}

package execution

import (
	"slices"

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
}

// setRoute registers id's route from its spec. Called before the container
// exists, so the container's first connection finds it.
func (m *Manager) setRoute(id string, spec JobSpec) {
	r := Route{Upstream: slices.Clone(spec.Upstream), WorkspaceID: spec.WorkspaceID}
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

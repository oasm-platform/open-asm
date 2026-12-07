package execution

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"

	"oasm-worker/internal/egress/upstream"
	"oasm-worker/internal/runtime"
)

func routeProxies(name string) []upstream.Proxy {
	return []upstream.Proxy{{
		ID: name + "-id", Name: name, Protocol: upstream.SOCKS5,
		Host: name + ".example", Port: 1080, Username: "u", Password: "p",
	}}
}

func TestRouteSetOnSubmitClearedOnRelease(t *testing.T) {
	for _, pooled := range []bool{false, true} {
		t.Run(fmt.Sprintf("pooled=%v", pooled), func(t *testing.T) {
			m := NewManager(&fakeEgressRT{}, 0)
			if pooled {
				m.SetPool(NewPoolManager(time.Minute, 4, 1))
			}
			ctx := context.Background()
			proxies := routeProxies("a")
			id, err := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "img:x", WorkspaceID: "ws-a", Upstream: proxies})
			if err != nil {
				t.Fatalf("submit: %v", err)
			}
			r, ok := m.RouteFor(id)
			if !ok {
				t.Fatal("route missing after submit")
			}
			if r.WorkspaceID != "ws-a" || !reflect.DeepEqual(r.Upstream, proxies) {
				t.Fatalf("route = %+v / %s, want ws-a + submitted proxies", r.Upstream, r.WorkspaceID)
			}
			// The stored route must not alias the caller's slice.
			proxies[0].Host = "mutated.example"
			if r2, _ := m.RouteFor(id); r2.Upstream[0].Host != "a.example" {
				t.Fatal("route aliases the caller's proxies slice")
			}
			if err := m.Release(ctx, id); err != nil {
				t.Fatalf("release: %v", err)
			}
			if _, ok := m.RouteFor(id); ok {
				t.Fatal("route must be removed on Release")
			}
		})
	}
}

// The route must exist before the container can start: its first egress
// connection must already find it.
func TestRouteSetBeforeContainerCreate(t *testing.T) {
	var m *Manager
	seen := false
	m = NewManager(&fakeEgressRT{createFn: func(_ context.Context, spec runtime.JobSpec, _ runtime.RuntimeOpts) (runtime.Handle, error) {
		_, seen = m.RouteFor(spec.ExecID)
		return runtime.Handle{ID: "c-1", Name: "c-1"}, nil
	}}, 0)
	if _, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("a")}); err != nil {
		t.Fatalf("submit: %v", err)
	}
	if !seen {
		t.Fatal("route must be registered before rt.Create")
	}
}

func TestRouteClearedOnSubmitFailure(t *testing.T) {
	var execID string
	rt := &fakeEgressRT{createFn: func(_ context.Context, spec runtime.JobSpec, _ runtime.RuntimeOpts) (runtime.Handle, error) {
		execID = spec.ExecID
		return runtime.Handle{}, errors.New("create failed")
	}}
	m := NewManager(rt, 0)
	if _, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("a")}); err == nil {
		t.Fatal("submit must fail when Create fails")
	}
	if execID == "" {
		t.Fatal("Create was not called")
	}
	if _, ok := m.RouteFor(execID); ok {
		t.Fatal("route must be removed when Submit fails")
	}
	if n := len(m.routes); n != 0 {
		t.Fatalf("routes left after failed submit: %d", n)
	}
}

// startFailRT fails every Start.
type startFailRT struct{ fakeEgressRT }

func (f *startFailRT) Start(context.Context, runtime.Handle) error { return errors.New("start failed") }

func TestRouteClearedOnStartFailureAndPoolExhausted(t *testing.T) {
	m := NewManager(&startFailRT{}, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	if _, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("a")}); err == nil {
		t.Fatal("submit must fail when Start fails")
	}
	if n := len(m.routes); n != 0 {
		t.Fatalf("routes left after Start failure: %d", n)
	}

	// Pool of one replica, held busy: the second Submit is refused.
	m2 := NewManager(&fakeEgressRT{}, 0)
	m2.SetPool(NewPoolManager(time.Minute, 1, 1))
	id, err := m2.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("a")})
	if err != nil {
		t.Fatalf("submit 1: %v", err)
	}
	if _, err := m2.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("b")}); err == nil {
		t.Fatal("second submit must be refused by the replica cap")
	}
	if n := len(m2.routes); n != 1 {
		t.Fatalf("routes = %d, want only the live execution's", n)
	}
	if _, ok := m2.RouteFor(id); !ok {
		t.Fatal("live execution lost its route")
	}
}

// Warm-pool reuse: the container's creator token resolves (ProxyAuth) to the
// execution currently on it, and that execution's route is the one used.
// Once it is released, the idle container's label (the released creator)
// has no route: a stray connection from an idle container is denied.
func TestRouteFollowsCurrentExecOnPoolReuse(t *testing.T) {
	m := newEgressManager()
	ctx := context.Background()
	idA, err := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "img:x", WorkspaceID: "ws", Upstream: routeProxies("a")})
	if err != nil {
		t.Fatalf("submit A: %v", err)
	}
	tok, _ := m.ExecToken(idA)
	if err := m.Release(ctx, idA); err != nil {
		t.Fatal(err)
	}
	if label, ok := m.ProxyAuth(tok); !ok || label != idA {
		t.Fatalf("idle ProxyAuth = (%q,%v), want creator %q", label, ok, idA)
	}
	if _, ok := m.RouteFor(idA); ok {
		t.Fatal("released creator must have no route while its container is idle")
	}

	proxiesB := routeProxies("b")
	idB, err := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "img:x", WorkspaceID: "ws", Upstream: proxiesB})
	if err != nil {
		t.Fatalf("submit B: %v", err)
	}
	label, ok := m.ProxyAuth(tok)
	if !ok || label != idB {
		t.Fatalf("ProxyAuth = (%q,%v), want exec B %q (pool reuse did not happen)", label, ok, idB)
	}
	r, ok := m.RouteFor(label)
	if !ok || !reflect.DeepEqual(r.Upstream, proxiesB) {
		t.Fatalf("RouteFor(B) = %+v,%v; want B's proxies", r.Upstream, ok)
	}

	if err := m.Release(ctx, idB); err != nil {
		t.Fatal(err)
	}
	label, ok = m.ProxyAuth(tok)
	if !ok {
		t.Fatal("creator token must still authenticate on the idle container")
	}
	if _, ok := m.RouteFor(label); ok {
		t.Fatalf("RouteFor(%q) after B's Release must be false", label)
	}
}

// Specs without Upstream (direct egress, agent tool runs) get a route with
// no proxies: present, so the egress proxy allows the connection directly.
func TestDirectSpecGetsDirectRoute(t *testing.T) {
	m := NewManager(&fakeEgressRT{}, 0)
	id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", WorkspaceID: "ws"})
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	r, ok := m.RouteFor(id)
	if !ok {
		t.Fatal("direct spec must still get a route")
	}
	if len(r.Upstream) != 0 || r.WorkspaceID != "ws" {
		t.Fatalf("route = %d proxies / %q, want direct for ws", len(r.Upstream), r.WorkspaceID)
	}
}

func TestRouteCannotSurviveTeardown(t *testing.T) {
	cases := []struct {
		name     string
		pooled   bool
		teardown func(m *Manager, id string)
	}{
		{"cancel", true, func(m *Manager, id string) { _ = m.Cancel(context.Background(), id) }},
		{"cancel-legacy", false, func(m *Manager, id string) { _ = m.Cancel(context.Background(), id) }},
		{"container-down", true, func(m *Manager, id string) { m.ContainerDown(id) }},
		{"container-down-legacy", false, func(m *Manager, id string) { m.ContainerDown(id) }},
		{"sweep-container", true, func(m *Manager, id string) {
			m.sweepContainer(poolEntry{ID: "c-1", ExecID: id, TokenExecID: id})
		}},
		{"gc-orphan", true, func(m *Manager, id string) {
			// A route whose execution is gone (any missed path) is collected.
			m.mu.Lock()
			delete(m.execs, id)
			m.mu.Unlock()
			m.gcEgressTokens()
		}},
		{"drain-pool", true, func(m *Manager, id string) {
			m.mu.Lock()
			delete(m.execs, id)
			m.mu.Unlock()
			m.DrainPool()
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := NewManager(&fakeEgressRT{}, 0)
			if tc.pooled {
				m.SetPool(NewPoolManager(time.Minute, 4, 1))
			}
			id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("a")})
			if err != nil {
				t.Fatalf("submit: %v", err)
			}
			tc.teardown(m, id)
			if _, ok := m.RouteFor(id); ok {
				t.Fatal("route survived teardown")
			}
		})
	}
}

func TestRouteGCKeepsLiveExecutions(t *testing.T) {
	m := newEgressManager()
	id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x", Upstream: routeProxies("a")})
	if err != nil {
		t.Fatal(err)
	}
	m.gcEgressTokens()
	if _, ok := m.RouteFor(id); !ok {
		t.Fatal("GC dropped a live execution's route")
	}
}

// Run with task worker:test-race.
func TestRouteConcurrentSubmitReleaseLookup(t *testing.T) {
	m := newEgressManager()
	ctx := context.Background()
	var wg sync.WaitGroup
	stop := make(chan struct{})
	ids := make(chan string, 256)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			case id := <-ids:
				m.RouteFor(id)
				m.gcEgressTokens()
			default:
				m.RouteFor("exec-1")
			}
		}
	}()
	var workers sync.WaitGroup
	for w := 0; w < 4; w++ {
		workers.Add(1)
		go func(w int) {
			defer workers.Done()
			for i := 0; i < 50; i++ {
				ws := fmt.Sprintf("ws-%d", w)
				id, err := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "img:x", WorkspaceID: ws, Upstream: routeProxies(ws)})
				if err != nil {
					continue
				}
				if r, ok := m.RouteFor(id); !ok || r.WorkspaceID != ws {
					t.Errorf("route for %s = %q,%v; want %s", id, r.WorkspaceID, ok, ws)
				}
				select {
				case ids <- id:
				default:
				}
				_ = m.Release(ctx, id)
				if _, ok := m.RouteFor(id); ok {
					t.Errorf("route for %s survived Release", id)
				}
			}
		}(w)
	}
	workers.Wait()
	close(stop)
	wg.Wait()
	m.routeMu.RLock()
	defer m.routeMu.RUnlock()
	if n := len(m.routes); n != 0 {
		t.Fatalf("routes left after all releases: %d", n)
	}
}

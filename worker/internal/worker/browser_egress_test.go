package worker

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"oasm-worker/internal/egress"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

// testEgress is a worker egress proxy over a real execution manager, with
// WORKER_EGRESS_ALLOW = allow.
type testEgress struct {
	mgr   *execution.Manager
	srv   *egress.Server
	lease egressLeaser
}

func startTestEgress(t *testing.T, allow string) *testEgress {
	t.Helper()
	mgr := execution.NewManager(runtime.NewFakeRuntime(), 0)
	prefixes, err := egress.ParseAllow(allow)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := egress.NewServer("127.0.0.1:0", mgr.ProxyAuth, egress.Options{Allow: prefixes, Routes: egressRoutes(mgr.RouteFor)})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = srv.Serve(ctx) }()
	return &testEgress{mgr: mgr, srv: srv, lease: newEgressLeaser(mgr.LeaseEgress, srv.Port())}
}

// serveOn runs handler on addr (127.0.0.2:0 is loopback outside an
// allowlist of 127.0.0.1/32), over TLS when tlsOn.
func serveOn(t *testing.T, addr string, tlsOn bool, h http.Handler) *httptest.Server {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Skipf("cannot listen on %s: %v", addr, err)
	}
	srv := httptest.NewUnstartedServer(h)
	_ = srv.Listener.Close()
	srv.Listener = ln
	if tlsOn {
		srv.StartTLS()
	} else {
		srv.Start()
	}
	t.Cleanup(srv.Close)
	return srv
}

// A session proxy that goes through the worker egress proxy applies the
// egress policy of its lease: an allowlisted target loads, a private one
// outside the allowlist is refused over plain HTTP and CONNECT, and a
// released lease reaches nothing.
func TestEgressSessionProxyAppliesPolicy(t *testing.T) {
	e := startTestEgress(t, "127.0.0.1/32")
	var deniedHit atomic.Bool
	ok := serveOn(t, "127.0.0.1:0", false, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") }))
	okTLS := serveOn(t, "127.0.0.1:0", true, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "tls-ok") }))
	denied := serveOn(t, "127.0.0.2:0", false, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { deniedHit.Store(true) }))
	deniedTLS := serveOn(t, "127.0.0.2:0", true, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { deniedHit.Store(true) }))

	via, release := e.lease(false)
	p, err := newEgressProxy(via, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	c := proxiedClient(t, p)

	for _, u := range []string{ok.URL, okTLS.URL} {
		resp, err := c.Get(u)
		if err != nil {
			t.Fatalf("GET %s: %v", u, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d %q", u, resp.StatusCode, body)
		}
	}
	resp, err := c.Get(denied.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("GET %s = %d, want 403", denied.URL, resp.StatusCode)
	}
	if _, err := c.Get(deniedTLS.URL); err == nil {
		t.Fatal("CONNECT to a private address outside the allowlist must fail")
	}
	if deniedHit.Load() {
		t.Fatal("a private target outside the allowlist was reached")
	}

	release()
	c.CloseIdleConnections()
	if resp, err := c.Get(ok.URL); err == nil {
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			t.Fatal("a released lease still reaches targets")
		}
	}
}

// A public-only lease (shared worker) refuses even an allowlisted private
// target, as an Obscura session there would.
func TestEgressSessionProxyPublicOnlyLease(t *testing.T) {
	e := startTestEgress(t, "127.0.0.1/32")
	var hit atomic.Bool
	ok := serveOn(t, "127.0.0.1:0", false, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit.Store(true) }))
	via, release := e.lease(true)
	defer release()
	p, err := newEgressProxy(via, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	resp, err := proxiedClient(t, p).Get(ok.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || hit.Load() {
		t.Fatalf("status = %d hit = %t, want 403 and no hit", resp.StatusCode, hit.Load())
	}
}

// countingLeases records each lease and its release.
type countingLeases struct {
	inner    egressLeaser
	leased   atomic.Int32
	released atomic.Int32
}

func (c *countingLeases) lease(publicOnly bool) (egressVia, func()) {
	c.leased.Add(1)
	via, release := c.inner(publicOnly)
	return via, func() { c.released.Add(1); release() }
}

// On a dedicated worker, a session that fell back from Obscura to the
// worker's Chromium goes through the egress proxy: a private target outside
// WORKER_EGRESS_ALLOW is refused, an allowlisted one loads, and the lease
// ends with the session. A plain Chromium session (no image) is unchanged.
func TestObscuraFallbackSessionUsesEgressPolicy(t *testing.T) {
	e := startTestEgress(t, "127.0.0.1/32")
	var deniedHits atomic.Int32
	denied := serveOn(t, "127.0.0.2:0", false, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		deniedHits.Add(1)
		_, _ = io.WriteString(w, "<title>private</title>")
	}))
	allowed := serveOn(t, "127.0.0.1:0", false, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "<title>allowed</title>")
	}))

	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	rt.CreateErr = errors.New("no such entrypoint")
	a := newTestBrowsers(t)
	a.obscura = o
	leases := &countingLeases{inner: e.lease}
	a.egressLease = leases.lease

	s, done, err := a.open(context.Background(), "obscura:broken")
	if err != nil {
		t.Fatal(err)
	}
	finish := sync.OnceFunc(done) // a failed check must not leave s locked
	defer finish()
	if s.backend != "chromium" || s.note != obscuraFailedNote || leases.leased.Load() != 1 {
		t.Fatalf("backend=%q note=%q leases=%d", s.backend, s.note, leases.leased.Load())
	}
	p, err := s.newTab(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_ = p.Navigate(denied.URL + "/")
	if deniedHits.Load() != 0 {
		t.Fatal("a fallback session reached a private target outside the allowlist")
	}
	if b := s.drainBlocked(); len(b) != 1 || !strings.HasPrefix(b[0], "BLOCKED GET "+denied.URL+"/ (") {
		t.Fatalf("blocked = %q", b)
	}
	if err := p.Navigate(allowed.URL + "/"); err != nil {
		t.Fatal(err)
	}
	_ = p.WaitLoad()
	if info, err := p.Info(); err != nil || info.Title != "allowed" {
		t.Fatalf("allowlisted page: title=%v err=%v", info, err)
	}
	finish()
	a.drop(s.id)
	if leases.released.Load() != 1 {
		t.Fatalf("lease released %d times after the session ended, want 1", leases.released.Load())
	}

	// Plain Chromium: no lease, no proxy, a local target is reached.
	plain, done2, err := a.open(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer done2()
	if leases.leased.Load() != 1 {
		t.Fatal("a plain chromium session took an egress lease")
	}
	p2, err := plain.newTab(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_ = p2.Navigate(denied.URL + "/")
	_ = p2.WaitLoad()
	if deniedHits.Load() == 0 {
		t.Fatal("a plain chromium session on a dedicated worker must stay unproxied")
	}
}

// Without an egress proxy there is no policy to give a fallback session, so
// the open fails with a retryable error instead.
func TestObscuraFallbackWithoutEgressFails(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	rt.CreateErr = errors.New("no such entrypoint")
	a := newTestBrowsers(t)
	a.obscura = o
	_, _, err := a.open(context.Background(), "obscura:broken")
	if err == nil || !strings.Contains(err.Error(), "obscura is unavailable (") || !strings.HasSuffix(err.Error(), "; retry shortly") || !errors.Is(err, errBrowserUnavailable) {
		t.Fatalf("err = %v", err)
	}
	images := &imageStub{}
	a.imagePresent, a.pullImage = images.isPresent, images.pull
	_, _, err = a.open(context.Background(), "obscura:1")
	if err == nil || !strings.Contains(err.Error(), "obscura is unavailable (its image is still downloading); retry shortly") {
		t.Fatalf("cold image err = %v", err)
	}
	if a.count() != 0 {
		t.Fatalf("sessions = %d", a.count())
	}
}

// ready and open take the Chromium lock separately: if another session
// relaunches the browser in between, the fallback must not run on a
// Chromium nobody checked honours per-context proxies (it would go direct).
func TestObscuraFallbackReverifiesProxyAfterReady(t *testing.T) {
	e := startTestEgress(t, "127.0.0.1/32")
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	rt.CreateErr = errors.New("no such entrypoint")
	a := newTestBrowsers(t)
	a.obscura = o
	a.egressLease = e.lease
	a.afterFallbackReady = func() {
		// What a relaunch by another session's ready leaves behind.
		a.chromium.mu.Lock()
		a.chromium.proxyVerified = false
		a.chromium.mu.Unlock()
	}
	_, done, err := a.open(context.Background(), "obscura:broken")
	if err != nil {
		t.Fatal(err)
	}
	done()
	a.chromium.mu.Lock()
	defer a.chromium.mu.Unlock()
	if !a.chromium.proxyVerified {
		t.Fatal("the fallback session opened on a browser whose per-context proxy was not verified")
	}
}

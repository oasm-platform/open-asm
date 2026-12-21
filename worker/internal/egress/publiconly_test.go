package egress

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"

	"oasm-worker/internal/egress/upstream"
)

// startRouted allowlists 127.0.0.0/8, standing in for WORKER_EGRESS_ALLOW
// (e.g. 10.0.0.0/8 on a sandboxed worker): a public-only route must not
// reach it over CONNECT, plain HTTP or SOCKS5.
func TestEgress_PublicOnlyTokenDeniesAllowlistedPrivate(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", PublicOnly: true})
	wantDenied(t, env, backend.addr)
	if backend.conns.Load() != 0 {
		t.Fatalf("backend conns = %d, want 0", backend.conns.Load())
	}

	// The brief's case verbatim: WORKER_EGRESS_ALLOW=10.0.0.0/8, target 10.0.0.5.
	env.srv.allow = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	env.srv.dialIP = func(_ context.Context, _, addr string) (net.Conn, error) {
		t.Fatalf("public-only route dialed %s", addr)
		return nil, nil
	}
	_, err := env.srv.dialFor(t.Context(), identity{label: "exec-test"}, "tcp", "10.0.0.5:443")
	var be *blockedError
	if !errors.As(err, &be) {
		t.Fatalf("10.0.0.5 err = %v, want blockedError", err)
	}
}

// Default behaviour is unchanged: without PublicOnly the allowlisted range
// is reachable on every path.
func TestEgress_NormalTokenAllowsAllowlistedPrivate(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	env.setRoute("exec-test", Route{WorkspaceID: "ws1"})

	code, c := connectStatus(t, env.srv, routeTok, backend.addr)
	if code != http.StatusOK {
		t.Fatalf("CONNECT status = %d, want 200", code)
	}
	echoThroughTunnel(t, c, "connect")

	c2, err := socksDial(t, env.srv, routeTok, backend.addr)
	if err != nil {
		t.Fatalf("SOCKS dial: %v", err)
	}
	echoThroughTunnel(t, c2, "socks")

	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("web:" + r.URL.Path))
	}))
	t.Cleanup(web.Close)
	if code, body := getStatus(t, env.srv, routeTok, web.URL+"/p"); code != http.StatusOK || body != "web:/p" {
		t.Fatalf("GET = %d %q", code, body)
	}
}

// DNS rebinding: a name that resolves to an allowlisted private address is
// refused at the resolved IP, not let through because the name is not a
// literal.
func TestEgress_PublicOnlyTokenDeniesReboundName(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	_, port, _ := net.SplitHostPort(backend.addr)
	env.srv.lookup = func(_ context.Context, host string) ([]string, error) {
		if host == "rebound.example" {
			return []string{"127.0.0.1"}, nil
		}
		return fakeLookup(host)
	}
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", PublicOnly: true})
	wantDeniedHTTP(t, env, net.JoinHostPort("rebound.example", port))
	if backend.conns.Load() != 0 {
		t.Fatalf("backend conns = %d, want 0", backend.conns.Load())
	}

	// Same name, normal route: the allowlist applies.
	env.setRoute("exec-test", Route{WorkspaceID: "ws1"})
	code, c := connectStatus(t, env.srv, routeTok, net.JoinHostPort("rebound.example", port))
	if code != http.StatusOK {
		t.Fatalf("normal route CONNECT status = %d, want 200", code)
	}
	echoThroughTunnel(t, c, "rebound")
}

// A public target stays reachable for a public-only route, by name and by
// literal (SOCKS5 hands the proxy a literal).
func TestEgress_PublicOnlyTokenAllowsPublicTarget(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	_, port, _ := net.SplitHostPort(backend.addr)
	const pub = "203.0.113.10"
	env.mu.Lock()
	env.mapped[net.JoinHostPort(pub, port)] = backend.addr
	env.mu.Unlock()
	env.srv.lookup = func(_ context.Context, host string) ([]string, error) {
		if host == "public.example" || host == pub {
			return []string{pub}, nil
		}
		return nil, errors.New("no such host")
	}
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", PublicOnly: true})

	code, c := connectStatus(t, env.srv, routeTok, net.JoinHostPort("public.example", port))
	if code != http.StatusOK {
		t.Fatalf("CONNECT status = %d, want 200", code)
	}
	echoThroughTunnel(t, c, "public")

	c2, err := socksDial(t, env.srv, routeTok, net.JoinHostPort(pub, port))
	if err != nil {
		t.Fatalf("SOCKS dial: %v", err)
	}
	echoThroughTunnel(t, c2, "public-socks")
}

// The upstream-proxy path vets the target with the same policy: a
// public-only route never asks its proxy for an allowlisted private target.
func TestEgress_PublicOnlyTokenUpstreamRouteDeniesAllowlistedPrivate(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	fp := startFakeUpstream(t, "")
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", PublicOnly: true,
		Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", fp.ln.Addr().String())}})
	wantDenied(t, env, backend.addr)
	if fp.conns.Load() != 0 || backend.conns.Load() != 0 {
		t.Fatalf("proxy conns = %d, backend conns = %d, want 0", fp.conns.Load(), backend.conns.Load())
	}
}

// On an upstream route the name is resolved and vetted here before any proxy
// is contacted: a rebound name never reaches the upstream.
func TestEgress_PublicOnlyTokenUpstreamRouteDeniesReboundName(t *testing.T) {
	env := startRouted(t, Options{})
	backend := startEchoBackend(t)
	_, port, _ := net.SplitHostPort(backend.addr)
	fp := startFakeUpstream(t, "")
	var looked atomic.Bool
	env.srv.lookup = func(_ context.Context, host string) ([]string, error) {
		if host == "rebound.example" {
			looked.Store(true)
			return []string{"127.0.0.1"}, nil
		}
		return fakeLookup(host)
	}
	env.setRoute("exec-test", Route{WorkspaceID: "ws1", PublicOnly: true,
		Upstream: []upstream.Proxy{env.proxyAt("p1", "192.0.2.1", fp.ln.Addr().String())}})
	wantDeniedHTTP(t, env, net.JoinHostPort("rebound.example", port))
	if !looked.Load() {
		t.Fatal("rebound.example was never resolved by the egress proxy")
	}
	if fp.conns.Load() != 0 || backend.conns.Load() != 0 {
		t.Fatalf("proxy conns = %d, backend conns = %d, want 0", fp.conns.Load(), backend.conns.Load())
	}
}

// fakeLookup answers IP literals as LookupHost does and fails every name, so
// the rebound tests never touch real DNS.
func fakeLookup(host string) ([]string, error) {
	if _, err := netip.ParseAddr(host); err == nil {
		return []string{host}, nil
	}
	return nil, errors.New("no such host")
}

// wantDeniedHTTP is wantDenied without SOCKS5: go-socks5 resolves a name with
// its own resolver and hands the proxy the IP, so a rebound name reaches
// dialFor over SOCKS5 only as a literal (covered by the literal tests).
func wantDeniedHTTP(t *testing.T, env *routedEnv, target string) {
	t.Helper()
	if code, _ := connectStatus(t, env.srv, routeTok, target); code != http.StatusForbidden {
		t.Fatalf("CONNECT status = %d, want 403", code)
	}
	if code, _ := getStatus(t, env.srv, routeTok, "http://"+target+"/"); code != http.StatusForbidden {
		t.Fatalf("GET status = %d, want 403", code)
	}
}

// The early name checks (plain HTTP, CONNECT, SNI, intercepted Host) apply
// the identity's own policy, so a public-only token is refused there, before
// any dial, for an allowlisted private target.
func TestEgress_PublicOnlyTokenRefusedAtPrecheck(t *testing.T) {
	env := startRouted(t, Options{})
	env.srv.allow = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	env.setRoute("exec-pub", Route{WorkspaceID: "ws1", PublicOnly: true})
	env.setRoute("exec-normal", Route{WorkspaceID: "ws1"})

	if !env.srv.deniedFor(identity{label: "exec-pub"}, "10.0.0.5") {
		t.Error("public-only token passed the precheck for an allowlisted private target")
	}
	if env.srv.deniedFor(identity{label: "exec-normal"}, "10.0.0.5") {
		t.Error("normal token refused an allowlisted target")
	}
	if env.srv.deniedFor(identity{label: "exec-pub"}, "203.0.113.10") {
		t.Error("public-only token refused a public target")
	}
}

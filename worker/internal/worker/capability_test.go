package worker

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"oasm-worker/internal/egress/upstream"
	"oasm-worker/internal/execution"
)

func capableInputs() capabilityInputs {
	return capabilityInputs{
		Mode:             "node",
		EgressListening:  true,
		ConnectorNetwork: "oasm-connectors",
		NetworkInternal:  true,
		HasEncryptionKey: true,
		SelfAddrsKnown:   true,
	}
}

func assertIncapable(t *testing.T, in capabilityInputs, wantReason string) {
	t.Helper()
	ok, reason := upstreamCapable(in)
	if ok {
		t.Fatal("worker must not advertise the upstream proxy capability")
	}
	if !strings.Contains(reason, wantReason) {
		t.Fatalf("reason = %q, want it to mention %q", reason, wantReason)
	}
}

func TestCapabilityTrue(t *testing.T) {
	ok, reason := upstreamCapable(capableInputs())
	if !ok || reason != "" {
		t.Fatalf("upstreamCapable = %v, %q; want true, \"\"", ok, reason)
	}
}

func TestCapabilityFalseWhenEgressOff(t *testing.T) {
	in := capableInputs()
	in.EgressListening = false
	assertIncapable(t, in, "egress proxy")
}

func TestCapabilityFalseWhenNetworkNotInternal(t *testing.T) {
	in := capableInputs()
	in.NetworkInternal = false
	assertIncapable(t, in, "not internal")

	in = capableInputs()
	in.ConnectorNetwork = ""
	in.NetworkInternal = false
	assertIncapable(t, in, "WORKER_CONNECTOR_NETWORK")

	// An internal flag without a network (a caller bug) never counts.
	in = capableInputs()
	in.ConnectorNetwork = ""
	assertIncapable(t, in, "WORKER_CONNECTOR_NETWORK")
}

func TestCapabilityFalseInCLIMode(t *testing.T) {
	for _, mode := range []string{"cli", "", "NODE"} {
		in := capableInputs()
		in.Mode = mode
		assertIncapable(t, in, "node mode")
	}
}

func TestCapabilityFalseWithoutKey(t *testing.T) {
	in := capableInputs()
	in.HasEncryptionKey = false
	assertIncapable(t, in, "encryption key")
}

// Without the worker's own addresses the proxy policy cannot refuse a
// "proxy" pointed back at the worker, so the capability is withheld.
func TestCapabilityFalseWhenSelfAddrsUnknown(t *testing.T) {
	in := capableInputs()
	in.SelfAddrsKnown = false
	assertIncapable(t, in, "worker interface addresses unknown")
}

// The egress server keys breaker state by WorkspaceID, so a routed
// execution without one is denied instead of sharing state across tenants.
func TestEgressRoutesAdapter(t *testing.T) {
	proxies := []upstream.Proxy{{ID: "p1", Protocol: upstream.SOCKS5, Host: "198.51.100.7", Port: 1080}}
	table := map[string]execution.Route{
		"exec-1": {Upstream: proxies, WorkspaceID: "ws-1"},
		"exec-2": {WorkspaceID: ""},
		"exec-3": {Upstream: proxies},
		"exec-4": {WorkspaceID: "ws-4", PublicOnly: true},
	}
	routes := egressRoutes(func(label string) (execution.Route, bool) {
		r, ok := table[label]
		return r, ok
	})

	if r, ok := routes("exec-1"); !ok || r.WorkspaceID != "ws-1" || len(r.Upstream) != 1 || r.Upstream[0].ID != "p1" {
		t.Fatalf("routed execution: got %v, %v", r, ok)
	}
	if r, ok := routes("exec-2"); !ok || len(r.Upstream) != 0 {
		t.Fatalf("direct execution: got %v, %v", r, ok)
	}
	if r, ok := routes("exec-4"); !ok || !r.PublicOnly {
		t.Fatalf("public-only execution: got %v, %v", r, ok)
	}
	if r, _ := routes("exec-1"); r.PublicOnly {
		t.Fatal("PublicOnly must default to off")
	}
	if _, ok := routes("exec-3"); ok {
		t.Fatal("a routed execution without a workspace must be denied")
	}
	if _, ok := routes("exec-unknown"); ok {
		t.Fatal("an unknown label must be denied")
	}
}

// Self holds the worker's own interface addresses plus whatever the deny
// hosts (connector dial host, gRPC host) resolve to; a bad allowlist fails
// closed to an empty one.
func TestUpstreamAddrPolicy(t *testing.T) {
	iface := []netip.Addr{netip.MustParseAddr("192.168.1.10")}
	lookup := func(_ context.Context, host string) ([]string, error) {
		switch host {
		case "core.internal":
			return []string{"10.1.2.3", "::ffff:10.1.2.4"}, nil
		case "gone.example":
			return nil, errors.New("no such host")
		}
		t.Fatalf("unexpected lookup %q", host)
		return nil, nil
	}
	var logged []string
	logf := func(format string, args ...any) { logged = append(logged, fmt.Sprintf(format, args...)) }

	p := upstreamAddrPolicy(context.Background(), "10.0.0.0/8", []string{"172.20.0.5", "core.internal", "gone.example"}, iface, lookup, logf)
	if len(p.Allow) != 1 || p.Allow[0] != netip.MustParsePrefix("10.0.0.0/8") {
		t.Fatalf("Allow = %v", p.Allow)
	}
	for _, want := range []string{"192.168.1.10", "172.20.0.5", "10.1.2.3", "10.1.2.4"} {
		if !slices.Contains(p.Self, netip.MustParseAddr(want)) {
			t.Fatalf("Self %v lacks %s", p.Self, want)
		}
	}
	if !slices.Equal(p.DenyHosts, []string{"172.20.0.5", "core.internal", "gone.example"}) {
		t.Fatalf("DenyHosts = %v", p.DenyHosts)
	}
	if len(logged) != 1 || !strings.Contains(logged[0], "gone.example") {
		t.Fatalf("an unresolvable deny host must be logged once, got %q", logged)
	}

	logged = nil
	p = upstreamAddrPolicy(context.Background(), "not-a-cidr", nil, iface, lookup, logf)
	if len(p.Allow) != 0 {
		t.Fatalf("an invalid allowlist must fail closed, got %v", p.Allow)
	}
	if len(logged) != 1 || !strings.Contains(logged[0], "WORKER_UPSTREAM_PROXY_ALLOW") {
		t.Fatalf("an invalid allowlist must be logged, got %q", logged)
	}
}

func TestAgentBrowserCapable(t *testing.T) {
	for _, c := range []struct {
		manager, confined, want bool
	}{{true, true, true}, {true, false, false}, {false, true, false}, {false, false, false}} {
		got, why := agentBrowserCapable(c.manager, c.confined)
		if got != c.want || (got == (why != "")) {
			t.Errorf("manager=%t confined=%t: capable=%t why=%q", c.manager, c.confined, got, why)
		}
	}
}

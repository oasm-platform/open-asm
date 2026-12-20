package worker

import (
	"context"
	"net"
	"net/netip"
	"slices"
	"strings"

	"oasm-worker/internal/egress"
	"oasm-worker/internal/egress/upstream"
	"oasm-worker/internal/execution"
)

// capabilityInputs is what decides whether this worker may advertise the
// upstream proxy capability. Fixed per process: a change (network, key,
// egress) needs a restart, which rejoins with the new value.
type capabilityInputs struct {
	Mode             string
	EgressListening  bool // listener up, Routes wired, runtime holds containers to it
	ConnectorNetwork string
	NetworkInternal  bool
	HasEncryptionKey bool
	SelfAddrsKnown   bool // interface addresses listed for the proxy policy's Self
}

// upstreamCapable is true only when every connection of a routed connector
// must pass through the egress proxy and its route can be delivered sealed.
// Otherwise the string is the first failing prerequisite.
func upstreamCapable(in capabilityInputs) (bool, string) {
	switch {
	case in.Mode != "node":
		return false, "not in node mode (WORKER_MODE=node runs connector containers)"
	case !in.EgressListening:
		return false, "egress proxy not running (WORKER_EGRESS_PROXY=off, listener failed, or no container engine)"
	case in.ConnectorNetwork == "":
		return false, "WORKER_CONNECTOR_NETWORK is not set"
	case !in.NetworkInternal:
		return false, "connector network " + in.ConnectorNetwork + " is not internal (or could not be inspected)"
	case !in.HasEncryptionKey:
		return false, "no encryption key (proxies arrive sealed)"
	case !in.SelfAddrsKnown:
		return false, "worker interface addresses unknown (the proxy policy could not refuse the worker itself)"
	}
	return true, ""
}

// agentBrowserCapable is true when this worker can hold agent browser session
// containers: they load arbitrary pages, so they must reach nothing but the
// egress proxy (node mode with Docker, the egress listener and an internal
// connector network). Otherwise the string says why not.
func agentBrowserCapable(hasManager, confinedToEgress bool) (bool, string) {
	switch {
	case !hasManager:
		return false, "no container engine (node mode with Docker runs the browser)"
	case !confinedToEgress:
		return false, "containers are not confined to the egress proxy (needs the egress proxy and an internal WORKER_CONNECTOR_NETWORK)"
	}
	return true, ""
}

// egressRoutes adapts the Manager's route table to the egress server. A
// routed execution without a workspace is denied: breaker state is keyed by
// workspace, and an empty one would be shared across tenants.
func egressRoutes(routeFor func(string) (execution.Route, bool)) func(string) (egress.Route, bool) {
	return func(label string) (egress.Route, bool) {
		r, ok := routeFor(label)
		if !ok || (len(r.Upstream) > 0 && r.WorkspaceID == "") {
			return egress.Route{}, false
		}
		return egress.Route{Upstream: r.Upstream, WorkspaceID: r.WorkspaceID, PublicOnly: r.PublicOnly}, true
	}
}

// upstreamAddrPolicy builds the proxy address policy (Ruling 7). Self is the
// worker's interface addresses plus what each deny host (connector dial
// host, gRPC host) resolves to now. A bad allowlist fails closed to none.
func upstreamAddrPolicy(ctx context.Context, allowList string, denyHosts []string, ifaceAddrs []netip.Addr,
	lookup func(context.Context, string) ([]string, error), logf func(string, ...any)) upstream.AddrPolicy {
	allow, err := egress.ParseAllow(allowList)
	if err != nil {
		logf("WORKER_UPSTREAM_PROXY_ALLOW ignored, only public upstream proxies allowed: %v", err)
		allow = nil
	}
	self := slices.Clone(ifaceAddrs)
	add := func(a netip.Addr) {
		if a = a.Unmap(); !slices.Contains(self, a) {
			self = append(self, a)
		}
	}
	for _, h := range denyHosts {
		if h == "" {
			continue
		}
		if ip, err := netip.ParseAddr(strings.Trim(h, "[]")); err == nil {
			add(ip)
			continue
		}
		answers, err := lookup(ctx, h)
		if err != nil {
			logf("upstream proxy policy: cannot resolve %s (still refused by name): %v", h, err)
			continue
		}
		for _, a := range answers {
			if ip, err := netip.ParseAddr(a); err == nil {
				add(ip)
			}
		}
	}
	return upstream.AddrPolicy{Allow: allow, Self: self, DenyHosts: slices.Clone(denyHosts)}
}

// interfaceAddrs lists the addresses of every local interface.
func interfaceAddrs() ([]netip.Addr, error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Addr
	for _, a := range addrs {
		if pfx, err := netip.ParsePrefix(a.String()); err == nil {
			out = append(out, pfx.Addr().Unmap())
		}
	}
	return out, nil
}

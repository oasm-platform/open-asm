package upstream

import (
	"context"
	"net/netip"
	"slices"
	"strings"

	"oasm-worker/internal/egress/netrules"
)

// AddrPolicy decides which addresses a proxy host may be dialed at
// (Ruling 7): public, or inside Allow, and never one of the hard-denied
// ranges or the worker's own addresses (Self), even when allowlisted.
type AddrPolicy struct {
	Allow     []netip.Prefix // WORKER_UPSTREAM_PROXY_ALLOW
	Self      []netip.Addr   // interface addrs, connector dial host, gRPC host
	DenyHosts []string       // refused by name, like the egress DenyHosts
}

// awsIMDSv6 is the EC2 metadata service over IPv6, a ULA that is not
// link-local and so needs naming.
var awsIMDSv6 = netip.MustParseAddr("fd00:ec2::254")

// Resolve vets host and returns the addresses it may be dialed at, unmapped
// and deduplicated, in answer order. The caller dials these exact addresses
// (no re-resolution). Errors carry no ProxyID; the caller sets it.
func (p AddrPolicy) Resolve(ctx context.Context, lookup func(context.Context, string) ([]string, error), host string) ([]netip.Addr, error) {
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	if slices.Contains(netrules.MetadataHosts, name) || slices.ContainsFunc(p.DenyHosts, func(d string) bool {
		return strings.EqualFold(name, strings.TrimSuffix(strings.Trim(d, "[]"), "."))
	}) {
		return nil, &Error{Kind: ProxyPolicy}
	}

	answers := []string{host}
	if _, err := netip.ParseAddr(host); err != nil {
		answers, err = lookup(ctx, host)
		if err != nil {
			// The resolver error names the host; it is dropped.
			return nil, &Error{Kind: ProxyUnreachable}
		}
	}

	var out []netip.Addr
	for _, a := range answers {
		ip, err := netip.ParseAddr(a)
		if err != nil || !p.allowed(ip) {
			continue
		}
		ip = ip.Unmap()
		if !slices.Contains(out, ip) {
			out = append(out, ip)
		}
	}
	if len(out) == 0 {
		return nil, &Error{Kind: ProxyPolicy}
	}
	return out, nil
}

func (p AddrPolicy) allowed(ip netip.Addr) bool {
	if ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if hardDenied(ip) || slices.ContainsFunc(p.Self, func(s netip.Addr) bool { return s.Unmap() == ip }) {
		return false
	}
	if v4, ok := netrules.EmbeddedIPv4(ip); ok {
		if hardDenied(v4) || slices.ContainsFunc(p.Self, func(s netip.Addr) bool { return s.Unmap() == v4 }) {
			return false
		}
	}
	if netrules.IsPublicAddr(ip) {
		return true
	}
	return slices.ContainsFunc(p.Allow, func(pfx netip.Prefix) bool { return pfx.Contains(ip) })
}

// hardDenied ranges are never reachable as a proxy, allowlist or not.
func hardDenied(ip netip.Addr) bool {
	if ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() ||
		ip.IsLinkLocalUnicast() || ip == awsIMDSv6 {
		return true
	}
	for _, pfx := range blockedIPs { // also 0.0.0.0/8, ::/96, broadcast
		if pfx.Contains(ip) {
			return true
		}
	}
	return false
}

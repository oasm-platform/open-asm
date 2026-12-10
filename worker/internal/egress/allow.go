package egress

import (
	"fmt"
	"net/netip"
	"strings"

	"oasm-worker/internal/egress/netrules"
)

// IsPublicAddr reports whether ip is a unicast address on the internet.
// Single source of truth for both proxies: the egress proxy (this package,
// the enforcement point for connector containers) and the browser proxy
// (worker/internal/worker, sandboxed browser sessions); the rules live in
// netrules so the upstream proxy client shares them without an import cycle.
func IsPublicAddr(ip netip.Addr) bool { return netrules.IsPublicAddr(ip) }

// denyTarget reports whether an egress target host must be refused before
// dialing: explicit DenyHosts entries, cloud-metadata names, or literal
// non-public IPs. Plain domain names pass here — the dial path resolves and
// vets the actual IPs (resolve-then-check) so DNS rebinding cannot smuggle a
// private target through.
func denyTarget(host string, denyHosts []string, allow []netip.Prefix) bool {
	// A trailing dot (absolute FQDN) names the same host.
	h := strings.TrimSuffix(strings.ToLower(strings.Trim(host, "[]")), ".")
	for _, d := range denyHosts {
		if strings.EqualFold(h, strings.Trim(d, "[]")) {
			return true
		}
	}
	for _, m := range netrules.MetadataHosts {
		if strings.EqualFold(h, m) {
			return true
		}
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		return !allowedAddr(ip, allow)
	}
	return false
}

// allowedAddr reports whether ip may be dialed: any public address, plus
// non-public addresses the worker operator listed (WORKER_EGRESS_ALLOW), e.g.
// an on-prem Nessus or Acunetix on a private IP.
func allowedAddr(ip netip.Addr, allow []netip.Prefix) bool {
	if IsPublicAddr(ip) {
		return true
	}
	ip = ip.Unmap()
	for _, p := range allow {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// ParseAllow parses a comma-separated list of IPs and CIDRs (a bare IP means
// that single address). Hostnames are rejected: names are vetted by the IP
// they resolve to, so list the IP or range instead.
func ParseAllow(list string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, f := range strings.Split(list, ",") {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if p, err := netip.ParsePrefix(f); err == nil {
			out = append(out, p.Masked())
			continue
		}
		ip, err := netip.ParseAddr(f)
		if err != nil {
			return nil, fmt.Errorf("egress allow %q: want an IP or CIDR", f)
		}
		ip = ip.Unmap()
		out = append(out, netip.PrefixFrom(ip, ip.BitLen()))
	}
	return out, nil
}

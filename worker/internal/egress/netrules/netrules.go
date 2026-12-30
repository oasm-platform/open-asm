// Package netrules holds the address classification shared by the egress
// proxy and its upstream proxy client. It is a leaf so both can import it
// without a cycle (egress imports egress/upstream).
package netrules

import "net/netip"

// NonPublicPrefixes lists special-purpose ranges that netip does not
// classify as private, loopback or link-local but that are not on the
// internet.
var NonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // "this network"
	netip.MustParsePrefix("100.64.0.0/10"),   // carrier-grade NAT
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
	netip.MustParsePrefix("198.18.0.0/15"),   // benchmarking
	netip.MustParsePrefix("240.0.0.0/4"),     // reserved
	netip.MustParsePrefix("::/96"),           // IPv4-compatible (deprecated)
	netip.MustParsePrefix("100::/64"),        // discard
	netip.MustParsePrefix("64:ff9b:1::/48"),  // local-use NAT64
	netip.MustParsePrefix("::ffff:0:0:0/96"), // IPv4-translated (SIIT)
	netip.MustParsePrefix("2001::/32"),       // Teredo
	netip.MustParsePrefix("fec0::/10"),       // site-local (deprecated)
}

// MetadataHosts are DNS names that always resolve to link-local/cloud
// metadata endpoints. Blocked by name because an attacker can reach them
// without ever dialing a literal IP.
var MetadataHosts = []string{
	"metadata.google.internal",
	"instance-data",
}

var (
	nat64   = netip.MustParsePrefix("64:ff9b::/96")
	sixTo4  = netip.MustParsePrefix("2002::/16")
	nothing = netip.Addr{}
)

// EmbeddedIPv4 returns the IPv4 address a NAT64 (64:ff9b::/96) or 6to4
// (2002::/16) address carries, so callers judge the address it reaches.
func EmbeddedIPv4(ip netip.Addr) (netip.Addr, bool) {
	if !ip.Is6() || ip.Is4In6() {
		return nothing, false
	}
	b := ip.As16()
	switch {
	case nat64.Contains(ip):
		return netip.AddrFrom4([4]byte(b[12:16])), true
	case sixTo4.Contains(ip):
		return netip.AddrFrom4([4]byte(b[2:6])), true
	}
	return nothing, false
}

// IsPublicAddr reports whether ip is a unicast address on the internet. An
// IPv4 address embedded by NAT64 or 6to4 is judged by that IPv4 address.
func IsPublicAddr(ip netip.Addr) bool {
	ip = ip.Unmap().WithZone("") // no prefix contains an address with a zone
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, pfx := range NonPublicPrefixes {
		if pfx.Contains(ip) {
			return false
		}
	}
	if v4, ok := EmbeddedIPv4(ip); ok {
		return IsPublicAddr(v4)
	}
	return true
}

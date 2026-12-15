// Package dnsresolver parses WORKER_DNS_RESOLVERS, the resolvers connector
// containers' DNS forwarder uses (OASM_DNS_RESOLVERS).
package dnsresolver

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

// Off is the WORKER_DNS_RESOLVERS value that keeps the connector default.
const Off = "off"

// Explicit returns the operator's WORKER_DNS_RESOLVERS as the comma-separated
// "host:port" list forwarded to connector containers (OASM_DNS_RESOLVERS), a
// port-less entry getting ":53". Empty, "off" and unparsable values yield "":
// connectors only get resolvers the operator set, never the host's resolv.conf.
func Explicit(override string) string {
	override = strings.TrimSpace(override)
	if override == "" || strings.EqualFold(override, Off) {
		return ""
	}
	resolvers, err := ParseOverride(override)
	if err != nil {
		return ""
	}
	return strings.Join(resolvers, ",")
}

// ParseOverride parses a comma-separated list of resolver IPs, each with an
// optional port. Anything that is not an IP literal is rejected: the value
// ends up in a container's environment, so only digits, dots, colons and
// brackets may reach it.
func ParseOverride(s string) ([]string, error) {
	var resolvers []string
	for _, entry := range strings.Split(s, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		resolver, err := parseResolver(entry)
		if err != nil {
			return nil, err
		}
		resolvers = append(resolvers, resolver)
	}
	if len(resolvers) == 0 {
		return nil, errors.New("no resolver in list")
	}
	return resolvers, nil
}

func parseResolver(entry string) (string, error) {
	if addr, err := netip.ParseAddr(entry); err == nil && addr.Zone() == "" {
		return net.JoinHostPort(addr.String(), "53"), nil
	}
	host, port, err := net.SplitHostPort(entry)
	if err != nil {
		return "", fmt.Errorf("resolver %q: not an IP or IP:port", entry)
	}
	addr, err := netip.ParseAddr(host)
	if err != nil || addr.Zone() != "" {
		return "", fmt.Errorf("resolver %q: %q is not an IP address", entry, host)
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return "", fmt.Errorf("resolver %q: invalid port %q", entry, port)
	}
	return net.JoinHostPort(addr.String(), strconv.Itoa(n)), nil
}

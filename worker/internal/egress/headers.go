package egress

import (
	"net/http"
	"strings"

	"golang.org/x/net/http/httpguts"
)

// Mirrors the workspace setting's validation in core-api; the worker checks
// again because whatever passes here is written onto upstream requests.
const (
	maxRunHeaders     = 20
	maxHeaderNameLen  = 128
	maxHeaderValueLen = 1024
)

// reservedHeaders would retarget the request (Host), break its framing
// (Content-Length, Transfer-Encoding) or are hop-by-hop, so a configured
// value must never replace them.
var reservedHeaders = map[string]bool{
	"Host": true, "Content-Length": true, "Transfer-Encoding": true, "Connection": true,
	"Keep-Alive": true, "Te": true, "Trailer": true, "Upgrade": true, "Expect": true,
}

// CleanHeaders keeps the configured headers that are safe to set on an
// upstream request, in order, dropping invalid, reserved and repeated names
// and anything past the cap.
func CleanHeaders(in []Header) []Header {
	var out []Header
	seen := map[string]bool{}
	for _, h := range in {
		if len(out) == maxRunHeaders {
			break
		}
		name := http.CanonicalHeaderKey(h.Name)
		if len(name) > maxHeaderNameLen || len(h.Value) > maxHeaderValueLen ||
			!httpguts.ValidHeaderFieldName(name) || !httpguts.ValidHeaderFieldValue(h.Value) ||
			reservedHeaders[name] || strings.HasPrefix(name, "Proxy-") || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, Header{Name: name, Value: h.Value})
	}
	return out
}

// setHeaders applies a run's configured headers, replacing the client's own
// value of the same name.
func setHeaders(h http.Header, headers []Header) {
	for _, x := range headers {
		h.Set(x.Name, x.Value)
	}
}

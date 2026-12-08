package egress

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCleanHeaders(t *testing.T) {
	in := []Header{
		{"X-Bug-Bounty", "alice"},
		{"User-Agent", "scanner/1.0"},
		{"x-bug-bounty", "dup"},          // duplicate name: first wins
		{"Host", "evil.example"},         // would retarget the request
		{"Content-Length", "0"},          // framing
		{"Transfer-Encoding", "chunked"}, // framing
		{"Connection", "keep-alive"},     // hop-by-hop
		{"Proxy-Authorization", "Basic"}, // meant for proxies
		{"Bad Name", "v"},                // not an HTTP token
		{"X-Split", "a\r\nInjected: 1"},  // header injection
		{"", "v"},                        // empty name
		{"X-Long", strings.Repeat("a", maxHeaderValueLen+1)},
	}
	got := CleanHeaders(in)
	want := []Header{{"X-Bug-Bounty", "alice"}, {"User-Agent", "scanner/1.0"}}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("CleanHeaders = %v, want %v", got, want)
	}
	var many []Header
	for i := range maxRunHeaders + 5 {
		many = append(many, Header{fmt.Sprintf("X-H%d", i), "v"})
	}
	if n := len(CleanHeaders(many)); n != maxRunHeaders {
		t.Fatalf("CleanHeaders kept %d headers, want at most %d", n, maxRunHeaders)
	}
}

// headerEcho answers with the request headers the upstream received.
func headerEcho(w http.ResponseWriter, r *http.Request) {
	fmt.Fprintf(w, "bounty=%s ua=%s", r.Header.Get("X-Bug-Bounty"), r.Header.Get("User-Agent"))
}

// Headers configured for the workspace reach the upstream on plain HTTP,
// replace a client's own value of the same name, and show in the log.
func TestForwardAddsRunHeaders(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(headerEcho))
	t.Cleanup(backend.Close)
	srv, runs, sink := startRunEgress(t, Options{})
	tok, revoke := runs.Issue("sess-h", false, Header{"X-Bug-Bounty", "alice"}, Header{"User-Agent", "oasm-agent"})
	defer revoke()

	req, _ := http.NewRequest(http.MethodGet, backendURL(t, backend)+"/", nil)
	req.Header.Set("User-Agent", "curl/8")
	resp, err := proxyClient(srv, tok).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "bounty=alice ua=oasm-agent" {
		t.Fatalf("upstream saw %q", body)
	}
	if e := sink.next(t); headerValue(e.RequestHeaders, "X-Bug-Bounty") != "alice" {
		t.Fatalf("log must show the header that went out, got %v", e.RequestHeaders)
	}
}

// Decrypted HTTPS gets the headers too.
func TestTunnelInterceptAddsRunHeaders(t *testing.T) {
	env := startIntercept(t, http.HandlerFunc(headerEcho), nil)
	tok, revoke := env.runs.Issue("sess-h", true, Header{"X-Bug-Bounty", "alice"})
	t.Cleanup(revoke)
	req, _ := http.NewRequest(http.MethodGet, "https://"+env.target+"/", nil)
	req.Header.Set("User-Agent", "curl/8")
	resp, err := env.client(tok).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "bounty=alice ua=curl/8" {
		t.Fatalf("upstream saw %q", body)
	}
}

// Connector traffic (execution tokens) never gets a workspace's headers.
func TestForwardConnectorTokenNoRunHeaders(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(headerEcho))
	t.Cleanup(backend.Close)
	srv, runs, _ := startRunEgress(t, Options{})
	_, revoke := runs.Issue("sess-h", false, Header{"X-Bug-Bounty", "alice"})
	defer revoke()
	resp, err := proxyClient(srv, "conn-tok").Get(backendURL(t, backend) + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if strings.Contains(string(body), "alice") {
		t.Fatalf("connector request must not carry run headers, upstream saw %q", body)
	}
}

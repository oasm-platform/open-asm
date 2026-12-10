package egress

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/proxy"
)

// Absolute-form http://host/ has no port; the proxy must dial host:80.
func TestHTTPForwardPortlessURLDialsPort80(t *testing.T) {
	srv := startEgress(t, testAuth("tok"), nil)
	srv.lookup = func(context.Context, string) ([]string, error) { return []string{"93.184.216.34"}, nil }
	dialed := make(chan string, 1)
	srv.dialIP = func(_ context.Context, _, addr string) (net.Conn, error) {
		dialed <- addr
		return nil, errors.New("stop")
	}
	pu, _ := url.Parse("http://tok@" + srv.Addr().String())
	c := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu)}}
	resp, err := c.Get("http://example.com/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	select {
	case got := <-dialed:
		if got != "93.184.216.34:80" {
			t.Fatalf("dialed %q, want 93.184.216.34:80", got)
		}
	default:
		t.Fatalf("no upstream dial (status %d)", resp.StatusCode)
	}
}

// An interim response (103 Early Hints, sent by CDNs) must not be taken for
// the final one: the client would get a bodiless 103 and never the 200.
func TestHTTPForwardInterimResponse(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = http.ReadRequest(bufio.NewReader(c))
		_, _ = io.WriteString(c, "HTTP/1.1 103 Early Hints\r\nLink: </a.css>; rel=preload\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	srv := startEgress(t, testAuth("tok"), localDialer())
	pu, _ := url.Parse("http://oasm:tok@" + srv.Addr().String())
	c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: http.ProxyURL(pu)}}
	resp, err := c.Get("http://localhost:" + port + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "hello" {
		t.Fatalf("status=%d body=%q, want 200 hello", resp.StatusCode, body)
	}
}

// A client sending Expect: 100-continue must get the final response, not 100.
func TestHTTPForwardExpectContinue(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_, _ = w.Write([]byte("got:" + string(b)))
	}))
	defer backend.Close()
	srv := startEgress(t, testAuth("tok"), localDialer())
	pu, _ := url.Parse("http://tok@" + srv.Addr().String())
	c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: http.ProxyURL(pu), ExpectContinueTimeout: time.Second}}
	req, _ := http.NewRequest(http.MethodPost, backendURL(t, backend)+"/", strings.NewReader("payload"))
	req.Header.Set("Expect", "100-continue")
	resp, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "got:payload" {
		t.Fatalf("status=%d body=%q", resp.StatusCode, body)
	}
}

// Upstream writes then closes: the SOCKS5 client must see EOF, not hang.
func TestSocks5UpstreamCloseReachesClient(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		_, _ = c.Write([]byte("banner"))
		_ = c.Close()
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	srv := startEgress(t, testAuth("tok"), localDialer())
	d, _ := proxy.SOCKS5("tcp", srv.Addr().String(), &proxy.Auth{User: "tok"}, proxy.Direct)
	c, err := d.Dial("tcp", "localhost:"+port)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(3 * time.Second))
	b, err := io.ReadAll(c)
	if err != nil || string(b) != "banner" {
		t.Fatalf("got %q err=%v, want banner + EOF", b, err)
	}
}

// rawhttp (nuclei raw/unsafe templates) CONNECTs with base64 of everything
// before "@" in the proxy URL and peeks 5 bytes after the status line; both
// must work or every raw request fails and nuclei marks the target
// unresponsive (issue #909). Connector containers get http://oasm:<token>@
// (#944), older workers http://<token>@.
func TestConnectRawhttpClient(t *testing.T) {
	for _, userinfo := range []string{"http://tok", "http://oasm:tok"} {
		t.Run(userinfo, func(t *testing.T) { testConnectRawhttp(t, userinfo) })
	}
}

func testConnectRawhttp(t *testing.T, userinfo string) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err == nil {
			defer c.Close()
			_, _ = io.Copy(io.Discard, c) // silent until the client speaks
		}
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	srv := startEgress(t, testAuth("tok"), localDialer())
	c, err := net.Dial("tcp", srv.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	auth := base64.StdEncoding.EncodeToString([]byte(userinfo))
	fmt.Fprintf(c, "CONNECT localhost:%s HTTP/1.1\r\nProxy-Authorization: Basic %s\r\n\r\n", port, auth)
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	br := bufio.NewReader(c)
	status, err := br.ReadString('\n')
	if err != nil || !strings.HasPrefix(status, "HTTP/1.1 200 ") {
		t.Fatalf("status line %q err=%v, want 200", status, err)
	}
	if _, err := br.Peek(5); err != nil {
		t.Fatalf("peek after status line: %v (rawhttp would hang here)", err)
	}
}

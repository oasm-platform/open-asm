package worker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"

	"oasm-worker/internal/egress"
)

// sessionProxy is the forward proxy a browser session of the worker's
// Chromium routes all of its traffic through
// (Target.createBrowserContext proxyServer). Sessions with neither policy
// below use no proxy.
//
// Public-only (newPublicProxy, a shared worker): any host may be browsed, but
// only public addresses are dialed, since the worker's local network is the
// platform's, not the tenant's. The check runs on the address each connection
// actually dials, after DNS, so a name that resolves somewhere local is
// refused too.
//
// Egress (newEgressProxy, a session that fell back from Obscura): every
// request goes through the worker egress proxy under the session's lease, so
// it gets the policy an Obscura container would. Chromium cannot send proxy
// credentials on its own, hence this hop that adds them.
type sessionProxy struct {
	ln      net.Listener
	srv     *http.Server
	rp      *httputil.ReverseProxy
	tr      *http.Transport
	onBlock func(line string)
	// tunnelDial opens a CONNECT tunnel to host:port.
	tunnelDial func(ctx context.Context, hostport string) (net.Conn, error)
	// dialable decides which addresses a public-only proxy may dial;
	// egress.IsPublicAddr outside tests.
	dialable func(netip.Addr) bool
}

// egressVia is the worker egress proxy and a session's lease token on it.
type egressVia struct {
	addr, token string
}

// egressLeaser leases egress for one fallback session (nil: the worker has
// no egress proxy). release ends the lease and is idempotent.
type egressLeaser func(publicOnly bool) (via egressVia, release func())

func newEgressLeaser(lease func(publicOnly bool) (label, token string, release func()), port int) egressLeaser {
	return func(publicOnly bool) (egressVia, func()) {
		_, token, release := lease(publicOnly)
		return egressVia{addr: net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), token: token}, release
	}
}

func newPublicProxy(onBlock func(line string)) (*sessionProxy, error) {
	p := &sessionProxy{onBlock: onBlock, dialable: egress.IsPublicAddr}
	dialer := &net.Dialer{Timeout: 10 * time.Second, Control: p.checkDial}
	p.tunnelDial = func(ctx context.Context, hostport string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp", hostport)
	}
	return p, p.serve(&http.Transport{DialContext: dialer.DialContext, IdleConnTimeout: 30 * time.Second})
}

func newEgressProxy(via egressVia, onBlock func(line string)) (*sessionProxy, error) {
	p := &sessionProxy{onBlock: onBlock}
	proxyURL := &url.URL{Scheme: "http", User: url.UserPassword("oasm", via.token), Host: via.addr}
	p.tunnelDial = func(ctx context.Context, hostport string) (net.Conn, error) {
		return dialEgressTunnel(ctx, via, hostport)
	}
	return p, p.serve(&http.Transport{Proxy: http.ProxyURL(proxyURL), IdleConnTimeout: 30 * time.Second})
}

func (p *sessionProxy) serve(tr *http.Transport) error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	p.ln, p.tr = ln, tr
	p.rp = &httputil.ReverseProxy{
		// The browser sends absolute-form URLs to a proxy; forward as is.
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL = r.In.URL
			r.Out.Host = r.In.Host
		},
		Transport:      tr,
		ErrorHandler:   p.upstreamError,
		ModifyResponse: p.noteEgressDenial,
	}
	p.srv = &http.Server{Handler: p, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = p.srv.Serve(ln) }()
	return nil
}

const egressDeniedBody = "egress denied by policy\n"

// noteEgressDenial logs a plain request the egress proxy refused, told from
// a target's own 403 by its body, which is restored for the browser.
func (p *sessionProxy) noteEgressDenial(resp *http.Response) error {
	if p.dialable != nil || resp.StatusCode != http.StatusForbidden {
		return nil
	}
	head, err := io.ReadAll(io.LimitReader(resp.Body, int64(len(egressDeniedBody))+1))
	resp.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(head), resp.Body), resp.Body}
	if err == nil && string(head) == egressDeniedBody {
		p.block(fmt.Sprintf("%s %s (refused by the egress policy)", resp.Request.Method, resp.Request.URL))
	}
	return nil
}

// dialEgressTunnel opens a CONNECT tunnel to hostport through the worker
// egress proxy under via's token.
func dialEgressTunnel(ctx context.Context, via egressVia, hostport string) (net.Conn, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", via.addr)
	if err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	req := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: hostport}, Host: hostport, Header: http.Header{}}
	req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("oasm:"+via.token)))
	if err := req.Write(conn); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = conn.Close()
		if resp.StatusCode == http.StatusForbidden {
			return nil, &blockedAddrError{reason: "egress policy"}
		}
		return nil, fmt.Errorf("egress proxy: CONNECT %s: %s", hostport, resp.Status)
	}
	_ = conn.SetDeadline(time.Time{})
	if br.Buffered() > 0 { // the target spoke first and its bytes are in br
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(b []byte) (int, error) { return c.r.Read(b) }

func (p *sessionProxy) addr() string { return p.ln.Addr().String() }

// close is a no-op on nil, the proxy of a session that has none.
func (p *sessionProxy) close() {
	if p == nil {
		return
	}
	_ = p.srv.Close()
	p.tr.CloseIdleConnections()
}

// blockedAddrError is a dial the session's policy refused.
type blockedAddrError struct {
	ip     netip.Addr
	reason string // set for an egress proxy refusal
}

func (e *blockedAddrError) Error() string {
	if e.reason != "" {
		return "refused by the " + e.reason
	}
	return fmt.Sprintf("%s is not a public address (this worker is shared)", e.ip)
}

// checkDial vets the address a connection is about to use, after DNS.
func (p *sessionProxy) checkDial(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return err
	}
	if ip = ip.Unmap().WithZone(""); !p.dialable(ip) {
		return &blockedAddrError{ip: ip}
	}
	return nil
}

func (p *sessionProxy) block(what string) {
	if p.onBlock != nil {
		p.onBlock("BLOCKED " + what)
	}
}

func (p *sessionProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		p.tunnel(w, r)
		return
	}
	if r.URL.Host == "" {
		http.Error(w, "proxy requires an absolute URL", http.StatusBadRequest)
		return
	}
	p.rp.ServeHTTP(w, r)
}

// upstreamError answers a failed forward, reporting a refused address.
func (p *sessionProxy) upstreamError(w http.ResponseWriter, r *http.Request, err error) {
	var be *blockedAddrError
	if errors.As(err, &be) {
		p.block(fmt.Sprintf("%s %s (%s)", r.Method, r.URL, be))
		http.Error(w, "blocked: "+be.Error(), http.StatusForbidden)
		return
	}
	http.Error(w, err.Error(), http.StatusBadGateway)
}

func (p *sessionProxy) tunnel(w http.ResponseWriter, r *http.Request) {
	dialCtx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	upstream, err := p.tunnelDial(dialCtx, r.Host)
	if err != nil {
		var be *blockedAddrError
		if errors.As(err, &be) {
			p.block(fmt.Sprintf("CONNECT %s (%s)", r.Host, be))
			http.Error(w, "blocked: "+be.Error(), http.StatusForbidden)
			return
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	client, buf, err := hj.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}
	_, _ = client.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
	go func() {
		// Bytes the client sent right after CONNECT may already be buffered.
		_, _ = io.Copy(upstream, buf)
		_ = upstream.Close()
	}()
	_, _ = io.Copy(client, upstream)
	_ = client.Close()
}

// sharedWorkerHostErr refuses up front a host that a shared worker's proxy
// would block anyway: localhost or a non-public IP.
func sharedWorkerHostErr(host string) error {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return fmt.Errorf("%s is the worker itself; this worker is shared, so the browser reaches only public hosts", host)
	}
	if ip, err := netip.ParseAddr(h); err == nil && !egress.IsPublicAddr(ip) {
		return fmt.Errorf("%s is not a public address; this worker is shared, so the browser reaches only public hosts", host)
	}
	return nil
}

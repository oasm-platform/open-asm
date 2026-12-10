package egress

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// LeafSource mints the certificate the proxy presents for host (a DNS name
// or an IP literal) on an intercepted connection.
type LeafSource interface {
	Leaf(host string) (*tls.Certificate, error)
}

const (
	firstByteWait   = 10 * time.Second
	clientHelloWait = 10 * time.Second
	clientTLSWait   = 10 * time.Second
)

var (
	errClientRejected   = errors.New("client rejected interception certificate")
	errHelloRead        = errors.New("client hello read")
	errClientCertWanted = errors.New("upstream requests a client certificate")
	// Any instant in the past: unblocks a pending read without closing.
	expired = time.Unix(1, 0)
)

// readerConn reads through r, which holds bytes already taken off Conn.
type readerConn struct {
	net.Conn
	r io.Reader
}

func (c *readerConn) Read(b []byte) (int, error) { return c.r.Read(b) }

// helloConn lets crypto/tls parse a ClientHello without answering it: reads
// are recorded for replay and nothing is ever written to the client.
type helloConn struct {
	r   io.Reader
	raw []byte
}

func (c *helloConn) Read(b []byte) (int, error) {
	n, err := c.r.Read(b)
	c.raw = append(c.raw, b[:n]...)
	return n, err
}
func (c *helloConn) Write(b []byte) (int, error)      { return len(b), nil }
func (c *helloConn) Close() error                     { return nil }
func (c *helloConn) LocalAddr() net.Addr              { return nil }
func (c *helloConn) RemoteAddr() net.Addr             { return nil }
func (c *helloConn) SetDeadline(time.Time) error      { return nil }
func (c *helloConn) SetReadDeadline(time.Time) error  { return nil }
func (c *helloConn) SetWriteDeadline(time.Time) error { return nil }

// readClientHello parses the ClientHello at the head of r. raw is every byte
// taken off r, parsed or not, and must be replayed to whoever handles the
// connection next.
func readClientHello(r io.Reader) (hello *tls.ClientHelloInfo, raw []byte, err error) {
	rec := &helloConn{r: r}
	err = tls.Server(rec, &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		hello = h
		return nil, errHelloRead
	}}).Handshake()
	if hello == nil {
		return nil, rec.raw, err
	}
	return hello, rec.raw, nil
}

// interceptable reports whether the proxy can stand in for the server: it
// only speaks TLS 1.2+ and HTTP/1.1, so anything else stays an opaque tunnel.
func interceptable(h *tls.ClientHelloInfo) bool {
	modern := slices.ContainsFunc(h.SupportedVersions, func(v uint16) bool { return v >= tls.VersionTLS12 })
	return modern && (len(h.SupportedProtos) == 0 || slices.Contains(h.SupportedProtos, "http/1.1"))
}

// firstByte waits for whichever side speaks first. clientTLS is true only
// when the client opened with a TLS handshake record and the upstream stayed
// silent; fromUp holds the byte the upstream sent, if any.
func firstByte(w *connResponseWriter, upstream net.Conn) (fromUp []byte, clientTLS bool) {
	upCh := make(chan []byte, 1)
	// Set before the goroutine starts: it may shorten this deadline, and
	// setting it afterwards would undo that.
	_ = w.conn.SetReadDeadline(time.Now().Add(firstByteWait))
	go func() {
		var one [1]byte
		n, err := upstream.Read(one[:])
		var ne net.Error
		if n > 0 || !errors.As(err, &ne) || !ne.Timeout() {
			// Server-first protocol (or a dead upstream): stop waiting for
			// a client that is itself waiting for the banner.
			_ = w.conn.SetReadDeadline(expired)
		}
		upCh <- one[:n]
	}()
	b, err := w.br.Peek(1)
	_ = upstream.SetReadDeadline(expired)
	fromUp = <-upCh
	_ = upstream.SetReadDeadline(time.Time{})
	_ = w.conn.SetReadDeadline(time.Time{})
	return fromUp, err == nil && len(fromUp) == 0 && b[0] == 0x16
}

// intercept decrypts a CONNECT tunnel of a run that opted in, and records
// one event per request instead of the tunnel's. Whenever it cannot be sure
// the client will accept that (not TLS, protocols it does not speak, an
// upstream certificate that does not verify, a host whose client refused
// the certificate before) it splices the tunnel untouched, replaying every
// byte it read meanwhile. A ClientHello it cannot parse, or one naming a
// denied host, is denied instead: its SNI would reach the target unchecked.
func (p *httpProxy) intercept(w *connResponseWriter, id identity, ev *eventRec, target, host, port string, upstream net.Conn) {
	defer upstream.Close()
	fromUp, clientTLS := firstByte(w, upstream)
	upR := io.MultiReader(bytes.NewReader(fromUp), upstream)
	if !clientTLS {
		p.splice(ev, id.label, target, w.conn, w.br, upstream, upR)
		return
	}
	_ = w.conn.SetReadDeadline(time.Now().Add(clientHelloWait))
	hello, raw, err := readClientHello(w.br)
	_ = w.conn.SetReadDeadline(time.Time{})
	clientR := io.MultiReader(bytes.NewReader(raw), w.br)
	if err != nil {
		// The SNI cannot be checked against the policy, so the tunnel cannot
		// be trusted with it (crypto/tls refuses e.g. a trailing-dot SNI).
		p.srv.logWarning("egress deny exec=%s method=CONNECT target=%s reason=unparsable-client-hello", id.label, target)
		ev.deny()
		return
	}
	if hello.ServerName != "" && denyTarget(hello.ServerName, p.srv.deny, p.srv.allow) {
		// The CONNECT host passed the policy; the name the client talks to
		// must pass it too, or a shared front end reaches a denied host.
		p.srv.logWarning("egress deny exec=%s method=CONNECT target=%s sni=%s reason=policy", id.label, target, hello.ServerName)
		ev.deny()
		return
	}
	if p.srv.passthrough.has(host, port) || !interceptable(hello) {
		p.splice(ev, id.label, target, w.conn, clientR, upstream, upR)
		return
	}
	name := hello.ServerName
	if name == "" {
		// A zone is local to this host and never appears in a certificate.
		name, _, _ = strings.Cut(host, "%")
	}
	leaf, err := p.srv.interceptor.Leaf(name)
	if err != nil {
		p.srv.logWarning("egress tls passthrough host=%s reason=leaf err=%v", target, err)
		p.splice(ev, id.label, target, w.conn, clientR, upstream, upR)
		return
	}

	// The upstream is verified before the client sees any certificate of
	// ours: a trusted leaf must never vouch for a server that failed.
	up := tls.Client(upstream, &tls.Config{ServerName: name, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS12, RootCAs: p.srv.upstreamRoots,
		// Only the client holds the certificate such a server asks for;
		// failing here, not on the first request, still allows passthrough.
		GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { return nil, errClientCertWanted }})
	_ = upstream.SetDeadline(time.Now().Add(p.srv.dialTO))
	err = up.Handshake()
	_ = upstream.SetDeadline(time.Time{})
	if err != nil {
		// That handshake used the conn up; the client gets a fresh one and
		// judges the server's certificate itself.
		_ = upstream.Close()
		p.srv.logInfo("egress tls passthrough host=%s reason=upstream-handshake err=%v", target, err)
		ctx, cancel := context.WithTimeout(context.Background(), p.srv.dialTO)
		fresh, err := p.srv.dial(ctx, "tcp", target)
		cancel()
		var be *blockedError
		if errors.As(err, &be) {
			p.srv.logWarning("egress deny exec=%s method=CONNECT target=%s reason=%s", id.label, target, be)
			ev.deny()
			return
		}
		if err != nil {
			p.srv.logWarning("egress upstream error exec=%s method=CONNECT target=%s err=%v", id.label, target, err)
			ev.fail(err)
			return
		}
		defer fresh.Close()
		defer p.holdUpstream(id, fresh)()
		p.splice(ev, id.label, target, w.conn, clientR, fresh, fresh)
		return
	}
	// Close sends close_notify, without which a client reads a
	// close-delimited body as truncated.
	defer up.Close()

	cl := tls.Server(&readerConn{Conn: w.conn, r: clientR}, &tls.Config{GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return leaf, nil }, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS12})
	_ = w.conn.SetDeadline(time.Now().Add(clientTLSWait))
	err = cl.Handshake()
	_ = w.conn.SetDeadline(time.Time{})
	if err != nil {
		p.clientRejected(ev, host, port, err)
		return
	}
	defer cl.Close()
	clLR := &io.LimitedReader{R: cl}
	clBR, upBR := bufio.NewReader(clLR), bufio.NewReader(up)
	// OpenSSL clients (curl) verify after the handshake and just close or
	// reset, with no alert: only the missing first request shows it.
	req, err := readRequestHead(clLR, clBR)
	if err != nil {
		p.clientRejected(ev, host, port, err)
		return
	}
	ev.drop()
	for {
		keep, upgraded := p.exchange(id, name, port, target, cl, req, up, upBR)
		if upgraded {
			p.splice(nil, id.label, target, cl, clBR, up, upBR)
			return
		}
		if !keep {
			return
		}
		if req, err = nextRequest(cl, clLR, clBR, up, upBR); err != nil {
			// No row can be built without a request, so this line is the
			// only trace of a client that sent something other than HTTP/1.1.
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				p.srv.logWarning("egress intercepted request unreadable exec=%s target=%s sni=%s err=%v", id.label, target, name, transportErr(err))
			}
			return
		}
	}
}

// nextRequest reads the client's next request on a kept-alive connection
// while watching the upstream: a server that closes its idle side (or speaks
// out of turn) must close the client's side too, or the client sends its
// next request into a dead connection, and a POST is not retried.
func nextRequest(cl net.Conn, clLR *io.LimitedReader, clBR *bufio.Reader, up net.Conn, upBR *bufio.Reader) (*http.Request, error) {
	upDone := make(chan struct{})
	go func() {
		defer close(upDone)
		_, err := upBR.Peek(1)
		var ne net.Error
		if !errors.As(err, &ne) || !ne.Timeout() {
			_ = cl.SetReadDeadline(expired)
		}
	}()
	req, err := readRequestHead(clLR, clBR)
	_ = up.SetReadDeadline(expired)
	<-upDone
	_ = up.SetReadDeadline(time.Time{})
	_ = cl.SetReadDeadline(time.Time{})
	return req, err
}

// clientRejected handles a client that failed before its first complete
// request. Clients report a refused certificate in too many ways (an alert,
// a plaintext alert crypto/tls sees as a bad MAC, a close, a reset) to tell
// it apart from other failures, so all of them pass the host through. A TLS
// probe (handshake, then close without a request) counts as a refusal too.
func (p *httpProxy) clientRejected(ev *eventRec, host, port string, err error) {
	if errors.Is(err, net.ErrClosed) {
		// The run was revoked: the client never got to decide.
		ev.cancel(err)
		return
	}
	ev.cancel(errClientRejected)
	p.srv.passthrough.add(host, port)
}

func hostOnly(hostport string) string {
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		return h
	}
	return hostport
}

// transportErr keeps decrypted bytes out of the log: ReadRequest's parse
// errors quote the offending request or header line.
func transportErr(err error) any {
	var op *net.OpError
	if errors.As(err, &op) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, io.ErrUnexpectedEOF) {
		return err
	}
	return "malformed"
}

// exchange proxies req and its response over an intercepted connection.
// keep is false when the connection cannot carry another request; upgraded
// means both sides switched protocols and the rest is opaque.
func (p *httpProxy) exchange(id identity, name, port, target string, cl net.Conn, req *http.Request, up net.Conn, upBR *bufio.Reader) (keep, upgraded bool) {
	rev := p.startEvent(id, "https", req.Method, name, port, 443)
	defer rev.done()
	if rev != nil {
		rev.TLSIntercepted = true
	}
	// ReadRequest moves Host out of the headers, and the row's host is the
	// SNI: without this a fronted request would not show its authority.
	if req.Host != "" {
		req.Header.Set("Host", req.Host)
	}
	rev.captureRequest(req)
	req.Header.Del("Host")
	defer rev.finishCapture(req)
	if reqHost := hostOnly(req.Host); reqHost != "" && denyTarget(reqHost, p.srv.deny, p.srv.allow) {
		p.srv.logWarning("egress deny exec=%s method=%s target=%s sni=%s host=%s reason=policy", id.label, req.Method, target, name, req.Host)
		rev.deny()
		_, _ = io.WriteString(cl, "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 24\r\nConnection: close\r\n\r\negress denied by policy\n")
		return false, false
	}
	// The body is sent unconditionally and the upstream never sees Expect,
	// so the client's wait for 100 Continue is answered here.
	if strings.EqualFold(req.Header.Get("Expect"), "100-continue") {
		_, _ = io.WriteString(cl, "HTTP/1.1 100 Continue\r\n\r\n")
	}
	req.Header.Del("Expect")
	// Meant for this proxy, never for the target (forward strips them too).
	req.Header.Del("Proxy-Authorization")
	req.Header.Del("Proxy-Authenticate")
	if _, ok := req.Header["User-Agent"]; !ok {
		// Request.Write adds Go's own User-Agent to a request without one.
		req.Header.Set("User-Agent", "")
	}
	// No error response on failure: closing is what the client would see
	// from the server itself, and lets it retry an idle-closed connection.
	if err := req.Write(up); err != nil {
		rev.fail(err)
		return false, false
	}
	p.srv.logInfo("egress allow exec=%s method=%s target=%s sni=%s host=%s tls=intercepted", id.label, req.Method, target, name, req.Host)
	resp, err := http.ReadResponse(upBR, req)
	// Interim responses (103 Early Hints) precede the final one; taking one
	// for the answer would pair every later response with the wrong request.
	for err == nil && resp.StatusCode < 200 && resp.StatusCode != http.StatusSwitchingProtocols {
		if err = writeHead(cl, resp); err == nil {
			resp, err = http.ReadResponse(upBR, req)
		}
	}
	if err != nil {
		rev.fail(err)
		return false, false
	}
	// No Close on the upstream body: it drains the rest, so a client that
	// hung up would keep the download running; the deferred up.Close ends it.
	resp.Body = io.NopCloser(rev.captureResponse(resp))
	cw := &errWriter{Writer: cl}
	if bodyAllowed(resp.StatusCode) {
		err = resp.Write(cw)
	} else {
		err = writeHead(cw, resp)
	}
	if rev != nil {
		rev.ResponseBytes = rev.respBody.total
		switch {
		case cw.err != nil:
			rev.cancel(cw.err)
		case err != nil:
			rev.fail(err)
		}
	}
	if err != nil {
		return false, false
	}
	return !req.Close && !resp.Close, resp.StatusCode == http.StatusSwitchingProtocols
}

func bodyAllowed(status int) bool {
	return status >= 200 && status != http.StatusNoContent && status != http.StatusNotModified
}

// writeHead writes a response that has no body. Response.Write would add
// "Content-Length: 0" when the request was a POST, PUT or PATCH, which RFC
// 9110 forbids on 1xx and 204.
func writeHead(w io.Writer, resp *http.Response) error {
	reason := strings.TrimSpace(strings.TrimPrefix(resp.Status, strconv.Itoa(resp.StatusCode)))
	if _, err := fmt.Fprintf(w, "HTTP/%d.%d %03d %s\r\n", resp.ProtoMajor, resp.ProtoMinor, resp.StatusCode, reason); err != nil {
		return err
	}
	if err := resp.Header.WriteSubset(w, map[string]bool{"Content-Length": true, "Transfer-Encoding": true}); err != nil {
		return err
	}
	_, err := io.WriteString(w, "\r\n")
	return err
}

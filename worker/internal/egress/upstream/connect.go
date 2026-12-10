package upstream

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"time"
)

// connectHeaderMax caps the CONNECT response header a proxy may send.
const connectHeaderMax = 16 << 10

// DialThrough dials the vetted proxyIP at p.Port, wraps it in TLS for HTTPS
// proxies, and asks the proxy for a tunnel to target (an IP literal: hostnames
// never reach the upstream, Ruling 6). Every failure is an *Error.
func DialThrough(ctx context.Context, dialIP func(ctx context.Context, network, addr string) (net.Conn, error), p Proxy, proxyIP netip.Addr, target netip.AddrPort, roots *x509.CertPool) (net.Conn, error) {
	// An invalid proxy's id is not echoed: it could be anything.
	if p.Validate() != nil {
		return nil, &Error{Kind: ProxyPolicy}
	}
	fail := func(k Kind, status int) error { return &Error{Kind: k, ProxyID: p.ID, Status: status} }
	if !proxyIP.IsValid() || proxyIP.Zone() != "" {
		return nil, fail(ProxyPolicy, 0)
	}
	target = netip.AddrPortFrom(target.Addr().Unmap(), target.Port())
	if !target.Addr().IsValid() || target.Addr().Zone() != "" || target.Port() == 0 {
		return nil, fail(Target, 0)
	}

	raw, err := dialIP(ctx, "tcp", netip.AddrPortFrom(proxyIP.Unmap(), uint16(p.Port)).String())
	if err != nil {
		return nil, fail(ProxyUnreachable, 0)
	}
	conn, err := handshake(ctx, raw, p, target, roots)
	if err != nil {
		_ = raw.Close()
		var ue *Error
		if !errors.As(err, &ue) {
			ue = &Error{Kind: ProxyUnreachable}
		}
		ue.ProxyID = p.ID
		return nil, ue
	}
	return conn, nil
}

// handshake runs TLS (HTTPS) and the tunnel request under ctx: its deadline
// bounds every read and write, and cancellation aborts a blocked read.
func handshake(ctx context.Context, raw net.Conn, p Proxy, target netip.AddrPort, roots *x509.CertPool) (net.Conn, error) {
	if d, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(d)
	}
	stop := context.AfterFunc(ctx, func() { _ = raw.SetDeadline(time.Unix(1, 0)) })

	conn := raw
	var err error
	if p.Protocol == HTTPS {
		tc := tls.Client(raw, &tls.Config{
			ServerName: p.Host, // an IP literal makes crypto/tls verify IP SANs
			MinVersion: tls.VersionTLS12,
			NextProtos: []string{"http/1.1"},
			RootCAs:    roots,
		})
		if tc.HandshakeContext(ctx) != nil {
			err = &Error{Kind: ProxyUnreachable}
		}
		conn = tc
	}
	if err == nil {
		if p.Protocol == SOCKS5 {
			err = socks5Connect(conn, p, target)
		} else {
			conn, err = httpConnect(conn, p, target)
		}
	}

	// A fired AfterFunc may poison the deadline at any time: fail instead.
	if !stop() && err == nil {
		err = &Error{Kind: ProxyUnreachable}
	}
	if err != nil {
		return nil, err
	}
	_ = raw.SetDeadline(time.Time{})
	return conn, nil
}

// ioKind classifies a read/write failure during the handshake: a timeout or
// write failure means the proxy did not answer; a short or garbled answer is
// a protocol error.
func ioKind(err error) Kind {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return ProxyUnreachable
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return ProxyProtocol
	}
	return ProxyUnreachable
}

// replyKind classifies a failure reading the tunnel reply, after the request
// was fully written (Ruling 8): the proxy accepted us and waits on the
// target, so a timeout or a network error is the target's (blackholed hosts
// are common in scans); a short or garbled reply is still the proxy's.
func replyKind(err error) Kind {
	var ne net.Error
	if errors.As(err, &ne) {
		return Target
	}
	return ProxyProtocol
}

// httpConnect writes the fixed-format CONNECT request (only Validate()d
// values reach it) and reads the response header, at most connectHeaderMax.
func httpConnect(conn net.Conn, p Proxy, target netip.AddrPort) (net.Conn, error) {
	t := target.String()
	req := "CONNECT " + t + " HTTP/1.1\r\nHost: " + t + "\r\n"
	if p.hasCredentials() {
		req += "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(p.Username+":"+p.Password)) + "\r\n"
	}
	// Validate (DialThrough) keeps these to allowed names and line-safe values.
	for _, h := range p.Headers {
		req += h.Name + ": " + h.Value + "\r\n"
	}
	req += "\r\n"
	if _, err := io.WriteString(conn, req); err != nil {
		return nil, &Error{Kind: ProxyUnreachable}
	}

	br := bufio.NewReader(io.LimitReader(conn, connectHeaderMax))
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		// Includes a header over the cap (the limit reads as EOF).
		return nil, &Error{Kind: replyKind(err)}
	}
	switch {
	case resp.StatusCode == http.StatusProxyAuthRequired:
		return nil, &Error{Kind: ProxyAuth, Status: resp.StatusCode}
	case resp.StatusCode < 200:
		return nil, &Error{Kind: ProxyProtocol, Status: resp.StatusCode}
	case resp.StatusCode >= 300:
		return nil, &Error{Kind: Target, Status: resp.StatusCode}
	}
	// A server-first target (SSH, SMTP) may have sent bytes in the same read
	// as the 200; they belong to the tunnel.
	if n := br.Buffered(); n > 0 {
		buf, _ := br.Peek(n)
		return &bufferedConn{Conn: conn, buf: append([]byte(nil), buf...)}, nil
	}
	return conn, nil
}

// bufferedConn yields buf before reading from Conn.
type bufferedConn struct {
	net.Conn
	buf []byte
}

func (c *bufferedConn) Read(b []byte) (int, error) {
	if len(c.buf) > 0 {
		n := copy(b, c.buf)
		c.buf = c.buf[n:]
		return n, nil
	}
	return c.Conn.Read(b)
}

// CloseWrite keeps half-close working through the tunnel (over an HTTPS
// proxy it is TLS close_notify). ErrUnsupported tells the caller to close
// instead, as it would for a conn without CloseWrite.
func (c *bufferedConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return errors.ErrUnsupported
}

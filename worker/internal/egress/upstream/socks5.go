package upstream

import (
	"encoding/binary"
	"io"
	"net"
	"net/netip"
)

// SOCKS5 wire constants (RFC 1928, RFC 1929).
const (
	socksVersion     = 0x05
	socksAuthVersion = 0x01
	methodNoAuth     = 0x00
	methodUserPass   = 0x02
	methodNone       = 0xFF
	cmdConnect       = 0x01
	atypIPv4         = 0x01
	atypDomain       = 0x03
	atypIPv6         = 0x04
)

// socks5Connect negotiates a CONNECT to target on conn. It reads exactly the
// bytes the protocol defines, so nothing past the reply is consumed.
func socks5Connect(conn net.Conn, p Proxy, target netip.AddrPort) error {
	greeting := []byte{socksVersion, 1, methodNoAuth}
	if p.hasCredentials() {
		greeting = []byte{socksVersion, 2, methodNoAuth, methodUserPass}
	}
	if _, err := conn.Write(greeting); err != nil {
		return &Error{Kind: ProxyUnreachable}
	}
	var sel [2]byte
	if _, err := io.ReadFull(conn, sel[:]); err != nil {
		return &Error{Kind: ioKind(err)}
	}
	switch {
	case sel[0] != socksVersion:
		return &Error{Kind: ProxyProtocol}
	case sel[1] == methodNone:
		return &Error{Kind: ProxyAuth}
	case sel[1] == methodUserPass && p.hasCredentials():
		if err := socks5Auth(conn, p); err != nil {
			return err
		}
	case sel[1] != methodNoAuth:
		return &Error{Kind: ProxyProtocol}
	}

	addr := target.Addr()
	req := []byte{socksVersion, cmdConnect, 0x00, atypIPv6}
	if addr.Is4() {
		req[3] = atypIPv4
	}
	req = append(req, addr.AsSlice()...)
	req = binary.BigEndian.AppendUint16(req, target.Port())
	if _, err := conn.Write(req); err != nil {
		return &Error{Kind: ProxyUnreachable}
	}
	return socks5Reply(conn)
}

func socks5Auth(conn net.Conn, p Proxy) error {
	// Validate() bounds each to 255 bytes, so the length bytes cannot wrap.
	msg := make([]byte, 0, 3+len(p.Username)+len(p.Password))
	msg = append(msg, socksAuthVersion, byte(len(p.Username)))
	msg = append(msg, p.Username...)
	msg = append(msg, byte(len(p.Password)))
	msg = append(msg, p.Password...)
	if _, err := conn.Write(msg); err != nil {
		return &Error{Kind: ProxyUnreachable}
	}
	var resp [2]byte
	if _, err := io.ReadFull(conn, resp[:]); err != nil {
		return &Error{Kind: ioKind(err)}
	}
	if resp[0] != socksAuthVersion {
		return &Error{Kind: ProxyProtocol}
	}
	if resp[1] != 0x00 {
		return &Error{Kind: ProxyAuth}
	}
	return nil
}

// socks5Reply reads the CONNECT reply and maps REP per Ruling 8. It runs
// after the request was written, so read failures go through replyKind.
func socks5Reply(conn net.Conn) error {
	var hdr [4]byte // VER REP RSV ATYP
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return &Error{Kind: replyKind(err)}
	}
	if hdr[0] != socksVersion {
		return &Error{Kind: ProxyProtocol}
	}
	if rep := int(hdr[1]); rep != 0x00 {
		switch {
		case rep == 0x01: // general SOCKS server failure
			return &Error{Kind: ProxyUnreachable, Status: rep}
		case rep >= 0x02 && rep <= 0x06: // ruleset, network, host, refused, TTL
			return &Error{Kind: Target, Status: rep}
		default: // 0x07 command, 0x08 address type, unassigned
			return &Error{Kind: ProxyProtocol, Status: rep}
		}
	}

	// Drain BND.ADDR and BND.PORT so the tunnel starts at the target's bytes.
	var n int
	switch hdr[3] {
	case atypIPv4:
		n = net.IPv4len
	case atypIPv6:
		n = net.IPv6len
	case atypDomain:
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return &Error{Kind: replyKind(err)}
		}
		n = int(l[0])
	default:
		return &Error{Kind: ProxyProtocol}
	}
	if _, err := io.ReadFull(conn, make([]byte, n+2)); err != nil {
		return &Error{Kind: replyKind(err)}
	}
	return nil
}

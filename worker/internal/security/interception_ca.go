package security

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"strings"
	"sync"
	"time"
)

const (
	// The key never leaves the process, so the CA lives as long as the worker
	// does; a validity past any realistic uptime means it never has to rotate
	// under commands that already trust it.
	caValidity      = 10 * 365 * 24 * time.Hour
	backdate        = time.Hour
	leafValidity    = 24 * time.Hour
	leafRenewWithin = time.Hour
	// Bounds memory; a flat reset is enough since minting a leaf is cheap.
	leafCacheMax = 1000
)

// InterceptionCA is the per-worker CA that signs the leaf certificates the
// egress proxy presents when it intercepts an agent command's HTTPS traffic.
// It exists only in memory: a key on disk would be readable by every agent
// command (same OS user) for as long as the file lives. It is safe for
// concurrent use.
type InterceptionCA struct {
	now func() time.Time

	mu     sync.Mutex
	cert   *x509.Certificate
	pem    []byte
	key    *ecdsa.PrivateKey
	leaves map[string]*tls.Certificate
	// One key for every leaf: generating a key per host would dominate the
	// cost of each intercepted connection.
	leafKey *ecdsa.PrivateKey
}

// NewInterceptionCA creates a fresh in-memory CA.
func NewInterceptionCA(now func() time.Time) (*InterceptionCA, error) {
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	c := &InterceptionCA{now: now, leafKey: leafKey}
	if err := c.renewLocked(); err != nil {
		return nil, err
	}
	return c, nil
}

// CertPEM is the current CA certificate in PEM form.
func (c *InterceptionCA) CertPEM() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return bytes.Clone(c.pem)
}

// Leaf returns a certificate for host (a DNS name or IP literal) signed by
// the CA.
func (c *InterceptionCA) Leaf(host string) (*tls.Certificate, error) {
	host = strings.ToLower(host)
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	if !validAt(c.cert, now) {
		// Only a clock step (a VM before NTP sync) gets here; leaves of this
		// CA would be rejected anyway.
		if err := c.renewLocked(); err != nil {
			return nil, err
		}
	}
	if leaf, ok := c.leaves[host]; ok && !now.Before(leaf.Leaf.NotBefore) && leaf.Leaf.NotAfter.Sub(now) > leafRenewWithin {
		return leaf, nil
	}
	if _, known := c.leaves[host]; !known && len(c.leaves) >= leafCacheMax {
		c.leaves = map[string]*tls.Certificate{}
	}

	serial, err := newSerial()
	if err != nil {
		return nil, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: host},
		NotBefore:    now.Add(-backdate),
		NotAfter:     minTime(now.Add(leafValidity), c.cert.NotAfter),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if ip := net.ParseIP(host); ip != nil {
		tmpl.IPAddresses = []net.IP{ip}
	} else {
		tmpl.DNSNames = []string{host}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, c.cert, &c.leafKey.PublicKey, c.key)
	if err != nil {
		return nil, err
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	leaf := &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: c.leafKey, Leaf: parsed}
	c.leaves[host] = leaf
	return leaf, nil
}

// renewLocked mints a new CA and drops the leaves of the old one.
func (c *InterceptionCA) renewLocked() error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, err := newSerial()
	if err != nil {
		return err
	}
	now := c.now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "OASM Worker Interception CA", Organization: []string{"OASM"}},
		NotBefore:             now.Add(-backdate),
		NotAfter:              now.Add(caValidity),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLenZero:        true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return err
	}
	c.cert, c.key, c.leaves = cert, key, map[string]*tls.Certificate{}
	c.pem = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	return nil
}

func newSerial() (*big.Int, error) {
	return rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
}

func validAt(cert *x509.Certificate, now time.Time) bool {
	return !now.Before(cert.NotBefore) && now.Before(cert.NotAfter)
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

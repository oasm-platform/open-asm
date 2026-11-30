package security

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	caValidity       = 365 * 24 * time.Hour
	caRotateWithin   = 30 * 24 * time.Hour
	leafBackdate     = time.Hour
	leafValidity     = 24 * time.Hour
	leafRenewWithin  = time.Hour
	rotateRetryEvery = time.Hour
	// Bounds memory; a flat reset is enough since minting a leaf is cheap.
	leafCacheMax = 1000
)

// InterceptionCA is the per-worker CA that signs the leaf certificates the
// egress proxy presents when it intercepts an agent command's HTTPS traffic.
// It is safe for concurrent use.
type InterceptionCA struct {
	base string
	now  func() time.Time
	logf func(format string, args ...any)

	mu     sync.Mutex
	cert   *x509.Certificate
	pem    []byte
	key    *ecdsa.PrivateKey
	leaves map[string]*tls.Certificate
	// One key for every leaf: generating a key per host would dominate the
	// cost of each intercepted connection.
	leafKey *ecdsa.PrivateKey
	// Rotation retries are throttled so a persistent disk fault does not cost
	// a key generation and a log line per intercepted connection.
	lastRotateFail time.Time
}

// LoadOrCreateInterceptionCA reads <base>.ca.key and <base>.ca.pem, or
// creates them when missing, unparsable, not yet valid or within 30 days of
// expiry. logf reports non-fatal rotation failures and may be nil.
func LoadOrCreateInterceptionCA(base string, now func() time.Time, logf func(format string, args ...any)) (*InterceptionCA, error) {
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	c := &InterceptionCA{base: base, now: now, logf: logf, leafKey: leafKey, leaves: map[string]*tls.Certificate{}}

	if cert, certPEM, key, err := c.load(); err == nil && caFresh(cert, now()) {
		c.cert, c.pem, c.key = cert, certPEM, key
		return c, nil
	}
	if err := c.rotate(); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *InterceptionCA) keyPath() string { return c.base + ".ca.key" }

func (c *InterceptionCA) certPath() string { return c.base + ".ca.pem" }

// CertPEM is the current CA certificate in PEM form.
func (c *InterceptionCA) CertPEM() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.pem
}

// Leaf returns a certificate for host (a DNS name or IP literal) signed by
// the CA. It rotates the CA first when it is near expiry.
func (c *InterceptionCA) Leaf(host string) (*tls.Certificate, error) {
	host = strings.ToLower(host)
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	if !caFresh(c.cert, now) && now.Sub(c.lastRotateFail) >= rotateRetryEvery {
		// The old CA is still what the files on disk describe, so keep
		// serving it.
		if err := c.rotateLocked(); err != nil {
			c.lastRotateFail = now
			if c.logf != nil {
				c.logf("interception CA rotation failed, still serving the old CA: %v", err)
			}
		}
	}

	if !now.Before(c.cert.NotAfter) {
		// Rotation kept failing: no leaf of this CA can verify, and an error
		// lets the proxy pass the host through instead.
		return nil, errors.New("interception CA expired")
	}
	if leaf, ok := c.leaves[host]; ok && leaf.Leaf.NotAfter.Sub(now) > leafRenewWithin {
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
		NotBefore:    now.Add(-leafBackdate),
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

func (c *InterceptionCA) load() (*x509.Certificate, []byte, *ecdsa.PrivateKey, error) {
	certPEM, err := os.ReadFile(c.certPath())
	if err != nil {
		return nil, nil, nil, err
	}
	keyPEM, err := os.ReadFile(c.keyPath())
	if err != nil {
		return nil, nil, nil, err
	}
	certBlock, _ := pem.Decode(certPEM)
	keyBlock, _ := pem.Decode(keyPEM)
	if certBlock == nil || keyBlock == nil {
		return nil, nil, nil, errors.New("interception CA: no PEM block")
	}
	cert, err := x509.ParseCertificate(certBlock.Bytes)
	if err != nil {
		return nil, nil, nil, err
	}
	parsedKey, err := x509.ParsePKCS8PrivateKey(keyBlock.Bytes)
	if err != nil {
		return nil, nil, nil, err
	}
	key, ok := parsedKey.(*ecdsa.PrivateKey)
	if !ok || !key.PublicKey.Equal(cert.PublicKey) {
		return nil, nil, nil, errors.New("interception CA: key does not match certificate")
	}
	return cert, certPEM, key, nil
}

func (c *InterceptionCA) rotate() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rotateLocked()
}

// rotateLocked mints a new CA, persists it, and only then swaps it in. On
// error the previous CA keeps serving from memory.
func (c *InterceptionCA) rotateLocked() error {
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
		NotBefore:             now.Add(-leafBackdate),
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
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	// Files first: clients trust whatever is on disk, so the served CA must
	// never get ahead of it.
	if err := c.writeFiles(keyPEM, certPEM); err != nil {
		return err
	}

	// Old leaves chain to the old CA, so they must go.
	c.cert, c.pem, c.key, c.leaves = cert, certPEM, key, map[string]*tls.Certificate{}
	return nil
}

// writeFiles stages both files next to their targets and renames them only
// once both are written, so a failure before the first rename leaves the
// previous pair untouched. A failed second rename leaves a mismatched pair,
// which the next load rotates.
func (c *InterceptionCA) writeFiles(keyPEM, certPEM []byte) error {
	keyTmp, err := stageFile(c.keyPath(), keyPEM, 0o600)
	if err != nil {
		return fmt.Errorf("interception CA key: %w", err)
	}
	certTmp, err := stageFile(c.certPath(), certPEM, 0o644)
	if err != nil {
		_ = os.Remove(keyTmp)
		return fmt.Errorf("interception CA cert: %w", err)
	}
	if err := os.Rename(keyTmp, c.keyPath()); err != nil {
		_ = os.Remove(keyTmp)
		_ = os.Remove(certTmp)
		return fmt.Errorf("interception CA key: %w", err)
	}
	if err := os.Rename(certTmp, c.certPath()); err != nil {
		_ = os.Remove(certTmp)
		return fmt.Errorf("interception CA cert: %w", err)
	}
	return nil
}

func stageFile(path string, data []byte, mode os.FileMode) (string, error) {
	f, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".tmp*")
	if err != nil {
		return "", err
	}
	// CreateTemp is 0600; set the final mode before the file is visible.
	err = f.Chmod(mode)
	if err == nil {
		_, err = f.Write(data)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func newSerial() (*big.Int, error) {
	return rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
}

// caFresh reports whether cert can keep signing: already valid (a clock that
// once ran ahead leaves a CA no client accepts yet) and not near expiry.
func caFresh(cert *x509.Certificate, now time.Time) bool {
	return !cert.NotBefore.After(now) && cert.NotAfter.Sub(now) >= caRotateWithin
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

package security

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"sync"
	"testing"
	"time"
)

func parseCAPEM(t *testing.T, raw []byte) *x509.Certificate {
	t.Helper()
	block, _ := pem.Decode(raw)
	if block == nil {
		t.Fatal("no PEM block")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return cert
}

func newTestCA(t *testing.T, now func() time.Time) *InterceptionCA {
	t.Helper()
	ca, err := NewInterceptionCA(now)
	if err != nil {
		t.Fatal(err)
	}
	return ca
}

func verifyLeaf(t *testing.T, ca *InterceptionCA, leaf *tls.Certificate, host string, at time.Time) error {
	t.Helper()
	pool := x509.NewCertPool()
	pool.AddCert(parseCAPEM(t, ca.CertPEM()))
	_, err := leaf.Leaf.Verify(x509.VerifyOptions{Roots: pool, DNSName: host, CurrentTime: at})
	return err
}

func TestInterceptionCAIsSigningCA(t *testing.T) {
	cert := parseCAPEM(t, newTestCA(t, time.Now).CertPEM())
	if !cert.IsCA || cert.KeyUsage&x509.KeyUsageCertSign == 0 || !cert.MaxPathLenZero {
		t.Fatal("not a path-length-0 signing CA")
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() {
		t.Fatalf("public key = %T, want ECDSA P-256", cert.PublicKey)
	}
	if cert.Subject.CommonName != "OASM Worker Interception CA" {
		t.Fatalf("CN = %q", cert.Subject.CommonName)
	}
}

// Each worker process gets its own CA: nothing is persisted that a later
// process (or an agent command reading the disk) could reuse.
func TestInterceptionCAPerProcess(t *testing.T) {
	a, b := newTestCA(t, time.Now), newTestCA(t, time.Now)
	if bytes.Equal(a.CertPEM(), b.CertPEM()) {
		t.Fatal("two CAs share a certificate")
	}
}

func TestInterceptionCACertPEMIsACopy(t *testing.T) {
	ca := newTestCA(t, time.Now)
	before := bytes.Clone(ca.CertPEM())
	ca.CertPEM()[0] ^= 0xff
	if !bytes.Equal(ca.CertPEM(), before) {
		t.Fatal("a caller's write changed the CA PEM")
	}
}

// Commands keep the CA PEM they started with, so the CA must not change
// under a long-running worker while it is valid.
func TestInterceptionCAStableWhileValid(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca := newTestCA(t, func() time.Time { return cur })
	before := ca.CertPEM()

	cur = cur.Add(2 * 365 * 24 * time.Hour)
	leaf, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(ca.CertPEM(), before) {
		t.Fatal("CA replaced while still valid")
	}
	if err := verifyLeaf(t, ca, leaf, "example.com", cur); err != nil {
		t.Fatal(err)
	}
}

func TestLeafVerifiesAgainstCA(t *testing.T) {
	ca := newTestCA(t, time.Now)
	for _, host := range []string{"example.com", "10.0.0.1"} {
		leaf, err := ca.Leaf(host)
		if err != nil {
			t.Fatal(err)
		}
		if leaf.Leaf == nil {
			t.Fatal("tls.Certificate.Leaf not set")
		}
		if got := leaf.Leaf.NotAfter.Sub(leaf.Leaf.NotBefore); got != 25*time.Hour {
			t.Fatalf("%s validity = %s, want 25h", host, got)
		}
		if err := verifyLeaf(t, ca, leaf, host, time.Now()); err != nil {
			t.Fatalf("%s: %v", host, err)
		}
	}

	ipLeaf, _ := ca.Leaf("10.0.0.1")
	if len(ipLeaf.Leaf.IPAddresses) != 1 || len(ipLeaf.Leaf.DNSNames) != 0 {
		t.Fatal("IP host must carry an IP SAN only")
	}
}

func TestLeafCached(t *testing.T) {
	ca := newTestCA(t, time.Now)
	a, err := ca.Leaf("Example.com")
	if err != nil {
		t.Fatal(err)
	}
	b, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if a != b {
		t.Fatal("leaf not cached")
	}
}

func TestLeafRemintedNearExpiry(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca := newTestCA(t, func() time.Time { return cur })
	a, _ := ca.Leaf("example.com")
	cur = cur.Add(23*time.Hour + 30*time.Minute)
	b, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if a == b {
		t.Fatal("leaf close to expiry was served from cache")
	}
}

// A leaf minted while the clock ran ahead is not yet valid once NTP steps
// the clock back; serving it from cache would fail every handshake.
func TestLeafRemintedWhenNotYetValid(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca := newTestCA(t, func() time.Time { return cur })

	cur = cur.Add(3 * time.Hour)
	if _, err := ca.Leaf("example.com"); err != nil {
		t.Fatal(err)
	}
	cur = cur.Add(-3 * time.Hour)
	leaf, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyLeaf(t, ca, leaf, "example.com", cur); err != nil {
		t.Fatalf("leaf must verify at the corrected time: %v", err)
	}
}

// A CA minted while the clock ran far ahead is replaced once the clock is
// corrected, instead of signing leaves no client accepts.
func TestLeafReplacesCAWhenClockStepsBack(t *testing.T) {
	cur := time.Now().Add(180 * 24 * time.Hour)
	ca := newTestCA(t, func() time.Time { return cur })

	cur = time.Now()
	leaf, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyLeaf(t, ca, leaf, "example.com", cur); err != nil {
		t.Fatalf("leaf must verify at the corrected time: %v", err)
	}
}

func TestLeafCacheResetsAtLimit(t *testing.T) {
	ca := newTestCA(t, time.Now)
	for i := 0; i < leafCacheMax; i++ {
		if _, err := ca.Leaf("h" + string(rune('a'+i%26)) + time.Duration(i).String() + ".test"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := ca.Leaf("one-more.test"); err != nil {
		t.Fatal(err)
	}
	ca.mu.Lock()
	n := len(ca.leaves)
	ca.mu.Unlock()
	if n != 1 {
		t.Fatalf("cache size after reset = %d, want 1", n)
	}
}

func TestLeafRemintKeepsCacheAtLimit(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca := newTestCA(t, func() time.Time { return cur })
	for i := 0; i < leafCacheMax; i++ {
		ca.leaves[time.Duration(i).String()+".test"] = &tls.Certificate{Leaf: &x509.Certificate{NotAfter: cur.Add(time.Minute)}}
	}
	if _, err := ca.Leaf("0s.test"); err != nil {
		t.Fatal(err)
	}
	if n := len(ca.leaves); n != leafCacheMax {
		t.Fatalf("cache size = %d, want %d", n, leafCacheMax)
	}
}

func TestLeafConcurrent(t *testing.T) {
	ca := newTestCA(t, time.Now)
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := ca.Leaf("example.com"); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
}

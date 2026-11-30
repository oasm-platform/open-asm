package security

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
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

func newTestCA(t *testing.T, now func() time.Time) (*InterceptionCA, string) {
	t.Helper()
	base := filepath.Join(t.TempDir(), ".worker-token")
	ca, err := LoadOrCreateInterceptionCA(base, now, nil)
	if err != nil {
		t.Fatal(err)
	}
	return ca, base
}

func TestInterceptionCACreatesFilesWithModes(t *testing.T) {
	ca, base := newTestCA(t, time.Now)

	info, err := os.Stat(base + ".ca.key")
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("key mode = %o, want 600", info.Mode().Perm())
	}

	raw, err := os.ReadFile(base + ".ca.pem")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(raw, ca.CertPEM()) {
		t.Fatal(".ca.pem differs from the served CA")
	}
	cert := parseCAPEM(t, raw)
	if !cert.IsCA || cert.KeyUsage&x509.KeyUsageCertSign == 0 {
		t.Fatal("not a signing CA")
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() {
		t.Fatalf("public key = %T, want ECDSA P-256", cert.PublicKey)
	}
	if got := cert.NotAfter.Sub(cert.NotBefore); got < 364*24*time.Hour || got > 366*24*time.Hour {
		t.Fatalf("validity = %s, want about 365d", got)
	}
	if cert.Subject.CommonName != "OASM Worker Interception CA" {
		t.Fatalf("CN = %q", cert.Subject.CommonName)
	}
}

func TestInterceptionCAReloadsSameCA(t *testing.T) {
	first, base := newTestCA(t, time.Now)
	second, err := LoadOrCreateInterceptionCA(base, time.Now, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first.CertPEM(), second.CertPEM()) {
		t.Fatal("reload produced a different CA")
	}
}

func TestInterceptionCARotatesNearExpiry(t *testing.T) {
	first, base := newTestCA(t, time.Now)
	old := parseCAPEM(t, first.CertPEM())

	later := old.NotAfter.Add(-29 * 24 * time.Hour)
	second, err := LoadOrCreateInterceptionCA(base, func() time.Time { return later }, nil)
	if err != nil {
		t.Fatal(err)
	}
	renewed := parseCAPEM(t, second.CertPEM())
	if renewed.SerialNumber.Cmp(old.SerialNumber) == 0 {
		t.Fatal("CA was not rotated")
	}
	onDisk, err := os.ReadFile(base + ".ca.pem")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(onDisk, second.CertPEM()) {
		t.Fatal("rotated CA not written to disk")
	}
}

func TestLeafRotatesCAInPlace(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca, base := newTestCA(t, func() time.Time { return cur })
	old := parseCAPEM(t, ca.CertPEM())

	cur = old.NotAfter.Add(-29 * 24 * time.Hour)
	if _, err := ca.Leaf("example.com"); err != nil {
		t.Fatal(err)
	}
	renewed := parseCAPEM(t, ca.CertPEM())
	if renewed.SerialNumber.Cmp(old.SerialNumber) == 0 {
		t.Fatal("CA was not rotated by Leaf")
	}
	onDisk, err := os.ReadFile(base + ".ca.pem")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(onDisk, ca.CertPEM()) {
		t.Fatal("rotated CA not written to disk")
	}
}

func TestLeafVerifiesAgainstCA(t *testing.T) {
	ca, _ := newTestCA(t, time.Now)
	pool := x509.NewCertPool()
	pool.AddCert(parseCAPEM(t, ca.CertPEM()))

	for _, host := range []string{"example.com", "10.0.0.1"} {
		leaf, err := ca.Leaf(host)
		if err != nil {
			t.Fatal(err)
		}
		cert := leaf.Leaf
		if cert == nil {
			t.Fatal("tls.Certificate.Leaf not set")
		}
		if got := cert.NotAfter.Sub(cert.NotBefore); got != 25*time.Hour {
			t.Fatalf("%s validity = %s, want 25h", host, got)
		}
		if _, err := cert.Verify(x509.VerifyOptions{Roots: pool, DNSName: host}); err != nil {
			t.Fatalf("%s: %v", host, err)
		}
	}

	ipLeaf, _ := ca.Leaf("10.0.0.1")
	if len(ipLeaf.Leaf.IPAddresses) != 1 || len(ipLeaf.Leaf.DNSNames) != 0 {
		t.Fatal("IP host must carry an IP SAN only")
	}
}

func TestLeafCached(t *testing.T) {
	ca, _ := newTestCA(t, time.Now)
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
	ca, _ := newTestCA(t, func() time.Time { return cur })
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

func TestLeafCacheResetsAtLimit(t *testing.T) {
	ca, _ := newTestCA(t, time.Now)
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

func TestLeafConcurrent(t *testing.T) {
	ca, _ := newTestCA(t, time.Now)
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

func TestLeafRotationRewritesBothFiles(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca, base := newTestCA(t, func() time.Time { return cur })
	oldKey, _ := os.ReadFile(base + ".ca.key")

	cur = parseCAPEM(t, ca.CertPEM()).NotAfter.Add(-29 * 24 * time.Hour)
	if _, err := ca.Leaf("example.com"); err != nil {
		t.Fatal(err)
	}
	newKey, _ := os.ReadFile(base + ".ca.key")
	if bytes.Equal(oldKey, newKey) {
		t.Fatal("key file not rewritten")
	}
	for path, want := range map[string]os.FileMode{base + ".ca.key": 0o600, base + ".ca.pem": 0o644} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != want {
			t.Fatalf("%s mode = %o, want %o", path, info.Mode().Perm(), want)
		}
	}
}

func TestLeafRotationFailureKeepsOldCA(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("directory permissions do not bind root")
	}
	cur := time.Now().Truncate(time.Second)
	var logs int
	base := filepath.Join(t.TempDir(), ".worker-token")
	ca, err := LoadOrCreateInterceptionCA(base, func() time.Time { return cur }, func(string, ...any) { logs++ })
	if err != nil {
		t.Fatal(err)
	}
	oldPEM := ca.CertPEM()
	oldFile, _ := os.ReadFile(base + ".ca.pem")

	dir := filepath.Dir(base)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

	cur = parseCAPEM(t, oldPEM).NotAfter.Add(-29 * 24 * time.Hour)
	leaf, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(parseCAPEM(t, oldPEM))
	if _, err := leaf.Leaf.Verify(x509.VerifyOptions{Roots: pool, DNSName: "example.com", CurrentTime: cur}); err != nil {
		t.Fatalf("leaf must chain to the old CA: %v", err)
	}
	if !bytes.Equal(ca.CertPEM(), oldPEM) {
		t.Fatal("in-memory CA changed despite failed write")
	}
	if after, _ := os.ReadFile(base + ".ca.pem"); !bytes.Equal(after, oldFile) {
		t.Fatal(".ca.pem changed")
	}
	if logs != 1 {
		t.Fatalf("logf calls = %d, want 1", logs)
	}

	cur = cur.Add(30 * time.Minute)
	if _, err := ca.Leaf("other.example.com"); err != nil {
		t.Fatal(err)
	}
	if logs != 1 {
		t.Fatalf("logf calls within the hour = %d, want 1", logs)
	}
}

func TestLeafRemintKeepsCacheAtLimit(t *testing.T) {
	cur := time.Now().Truncate(time.Second)
	ca, _ := newTestCA(t, func() time.Time { return cur })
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

// A clock that ran ahead once (a VM before NTP sync) must not leave a CA on
// disk that every client rejects as not yet valid.
func TestInterceptionCAFromTheFutureIsReplaced(t *testing.T) {
	ahead := time.Now().Add(180 * 24 * time.Hour)
	_, base := newTestCA(t, func() time.Time { return ahead })

	ca, err := LoadOrCreateInterceptionCA(base, time.Now, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cert := parseCAPEM(t, ca.CertPEM()); cert.NotBefore.After(time.Now()) {
		t.Fatalf("loaded CA not valid before %s", cert.NotBefore)
	}
}

func TestLeafRotatesCAWhenClockStepsBack(t *testing.T) {
	cur := time.Now().Add(180 * 24 * time.Hour)
	ca, _ := newTestCA(t, func() time.Time { return cur })

	cur = time.Now()
	leaf, err := ca.Leaf("example.com")
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(parseCAPEM(t, ca.CertPEM()))
	if _, err := leaf.Leaf.Verify(x509.VerifyOptions{Roots: pool, DNSName: "example.com", CurrentTime: cur}); err != nil {
		t.Fatalf("leaf must verify at the corrected time: %v", err)
	}
}

// Past expiry no leaf can verify; an error lets the proxy pass the host
// through instead of failing every handshake.
func TestLeafFailsOnceCAExpired(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("directory permissions do not bind root")
	}
	cur := time.Now().Truncate(time.Second)
	base := filepath.Join(t.TempDir(), ".worker-token")
	ca, err := LoadOrCreateInterceptionCA(base, func() time.Time { return cur }, func(string, ...any) {})
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(base)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

	cur = parseCAPEM(t, ca.CertPEM()).NotAfter.Add(time.Minute)
	if _, err := ca.Leaf("example.com"); err == nil {
		t.Fatal("Leaf from an expired CA must fail")
	}
}

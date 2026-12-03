package worker

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestSystemCABundleOrder(t *testing.T) {
	files := map[string]string{
		"/custom/ca.pem":                     "custom",
		"/etc/pki/tls/certs/ca-bundle.crt":   "rhel",
		"/etc/ssl/certs/ca-certificates.crt": "debian",
	}
	read := func(p string) ([]byte, error) {
		if v, ok := files[p]; ok {
			return []byte(v), nil
		}
		return nil, errors.New("missing")
	}
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

	if got := systemCABundle(env(map[string]string{"SSL_CERT_FILE": "/custom/ca.pem"}), read); string(got) != "custom" {
		t.Fatalf("SSL_CERT_FILE must win, got %q", got)
	}
	if got := systemCABundle(env(nil), read); string(got) != "debian" {
		t.Fatalf("first readable path must win, got %q", got)
	}
	// An unreadable SSL_CERT_FILE falls through to the distro paths.
	if got := systemCABundle(env(map[string]string{"SSL_CERT_FILE": "/nope"}), read); string(got) != "debian" {
		t.Fatalf("unreadable SSL_CERT_FILE must fall through, got %q", got)
	}
	delete(files, "/etc/ssl/certs/ca-certificates.crt")
	if got := systemCABundle(env(nil), read); string(got) != "rhel" {
		t.Fatalf("got %q, want rhel", got)
	}
	// The RHEL extracted bundle is probed after cacert.pem, before cert.pem.
	files = map[string]string{
		"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem": "extracted",
		"/etc/ssl/cert.pem": "alpine",
	}
	if got := systemCABundle(env(nil), read); string(got) != "extracted" {
		t.Fatalf("got %q, want extracted", got)
	}
	delete(files, "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem")
	if got := systemCABundle(env(nil), read); string(got) != "alpine" {
		t.Fatalf("got %q, want alpine", got)
	}
	files = map[string]string{}
	if got := systemCABundle(env(nil), read); got != nil {
		t.Fatalf("no bundle must give nil, got %q", got)
	}
}

// The paths come from the host env and are read inline at startup: a device
// or an oversized file must be skipped, not read until the worker hangs or
// runs out of memory.
func TestReadCAFileRejectsNonRegularAndOversized(t *testing.T) {
	if _, err := readCAFile("/dev/zero"); err == nil {
		t.Fatal("/dev/zero must be rejected")
	}
	big := filepath.Join(t.TempDir(), "big.pem")
	if err := os.WriteFile(big, make([]byte, maxCAFileSize+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readCAFile(big); err == nil {
		t.Fatal("a file over the cap must be rejected")
	}
	ok := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ok, []byte("pem"), 0o600); err != nil {
		t.Fatal(err)
	}
	if b, err := readCAFile(ok); err != nil || string(b) != "pem" {
		t.Fatalf("readCAFile = %q, %v", b, err)
	}
}

// A CA the host only lists in a tool-specific variable (an internal scanner
// behind a corporate CA) must stay trusted: the bundle replaces those
// variables for intercepted commands.
func TestSystemCABundleKeepsToolSpecificCAs(t *testing.T) {
	files := map[string]string{
		"/etc/ssl/certs/ca-certificates.crt": "debian\n",
		"/corp/requests.pem":                 "corp-requests\n",
		"/corp/node.pem":                     "corp-node",
	}
	read := func(p string) ([]byte, error) {
		if v, ok := files[p]; ok {
			return []byte(v), nil
		}
		return nil, errors.New("missing")
	}
	vars := map[string]string{
		"REQUESTS_CA_BUNDLE":  "/corp/requests.pem",
		"NODE_EXTRA_CA_CERTS": "/corp/node.pem",
		"CURL_CA_BUNDLE":      "/etc/ssl/certs/ca-certificates.crt",
		"GIT_SSL_CAINFO":      "/nope",
	}
	got := string(systemCABundle(func(k string) string { return vars[k] }, read))
	if got != "debian\ncorp-requests\ncorp-node" {
		t.Fatalf("bundle = %q, want the system roots then each extra file once", got)
	}
}

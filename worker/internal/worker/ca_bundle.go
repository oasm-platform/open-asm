package worker

// linuxCABundlePaths are the distro locations of the system trust store as a
// single PEM file, in the order Go's crypto/x509 probes them.
var linuxCABundlePaths = []string{
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/ca-bundle.pem",
	"/etc/pki/tls/cacert.pem",
	"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
	"/etc/ssl/cert.pem",
}

// toolCAVars name files that some clients trust instead of (or, for Node, on
// top of) the system roots. Intercepted commands get these pointed at their
// bundle, so any CA the host lists there has to be in it.
var toolCAVars = []string{"CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"}

// systemCABundle returns the host's trusted roots as one PEM file, or nil
// when none can be read. Interception needs it because SSL_CERT_FILE and
// friends replace, not extend, a client's trust store: the per-command bundle
// is this plus the interception CA, so passthrough connections to real
// servers keep verifying. Readable files named by toolCAVars are appended,
// or a command against an internal server behind a corporate CA would lose
// the trust it had without interception.
func systemCABundle(getenv func(string) string, read func(string) ([]byte, error)) []byte {
	candidates := linuxCABundlePaths
	if p := getenv("SSL_CERT_FILE"); p != "" {
		candidates = append([]string{p}, candidates...)
	}
	var bundle []byte
	seen := map[string]bool{}
	for _, p := range candidates {
		if b, err := read(p); err == nil && len(b) > 0 {
			bundle, seen[p] = b, true
			break
		}
	}
	if bundle == nil {
		return nil
	}
	for _, k := range toolCAVars {
		p := getenv(k)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		if b, err := read(p); err == nil && len(b) > 0 {
			bundle = append(withNewline(bundle), b...)
		}
	}
	return bundle
}

func withNewline(b []byte) []byte {
	if len(b) > 0 && b[len(b)-1] != '\n' {
		return append(b, '\n')
	}
	return b
}

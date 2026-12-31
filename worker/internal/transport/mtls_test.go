package transport

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

// writeCert issues a certificate signed by parent (nil = self-signed CA) and
// writes it and its key as PEM files.
func writeCert(t *testing.T, dir, name string, parent *tls.Certificate) (tls.Certificate, string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: parent == nil, BasicConstraintsValid: true,
	}
	signer, signerKey := tmpl, any(key)
	if parent != nil {
		signer, signerKey = parent.Leaf, parent.PrivateKey
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, signer, key.Public(), signerKey)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	keyDER, _ := x509.MarshalPKCS8PrivateKey(key)
	certFile, keyFile := filepath.Join(dir, name+".crt"), filepath.Join(dir, name+".key")
	for path, block := range map[string]*pem.Block{certFile: {Type: "CERTIFICATE", Bytes: der}, keyFile: {Type: "PRIVATE KEY", Bytes: keyDER}} {
		if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, certFile, keyFile
}

// A core-api behind a private CA that wants a client certificate is reachable
// with the settings, and not with the CA or the name missing.
func TestLoadTLSCredentialsAgainstAPrivateCA(t *testing.T) {
	dir := t.TempDir()
	ca, caFile, _ := writeCert(t, dir, "ca", nil)
	server, _, _ := writeCert(t, dir, "core.internal", &ca)
	_, certFile, keyFile := writeCert(t, dir, "worker", &ca)
	pool := x509.NewCertPool()
	pool.AddCert(ca.Leaf)

	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{
		Certificates: []tls.Certificate{server}, ClientCAs: pool, ClientAuth: tls.RequireAndVerifyClientCert,
	})))
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()

	for name, tc := range map[string]struct {
		files [3]string
		name  string
		want  codes.Code
	}{
		"every setting":  {[3]string{caFile, certFile, keyFile}, "core.internal", codes.Unimplemented}, // the call got through
		"no CA":          {[3]string{"", certFile, keyFile}, "core.internal", codes.Unavailable},
		"no server name": {[3]string{caFile, certFile, keyFile}, "", codes.Unavailable},
		"no client cert": {[3]string{caFile, "", ""}, "core.internal", codes.Unavailable},
	} {
		creds, err := LoadTLSCredentials(tc.files[0], tc.files[1], tc.files[2], tc.name)
		if err != nil {
			t.Fatal(err)
		}
		conn, err := grpc.NewClient(lis.Addr().String(), grpc.WithTransportCredentials(creds))
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err = conn.Invoke(ctx, "/x.Y/Z", &emptypb.Empty{}, &emptypb.Empty{})
		cancel()
		_ = conn.Close()
		if status.Code(err) != tc.want {
			t.Errorf("%s: %v, want %v", name, err, tc.want)
		}
	}
}

func TestLoadTLSCredentialsRejectsBadFiles(t *testing.T) {
	dir := t.TempDir()
	_, certFile, keyFile := writeCert(t, dir, "ca", nil)
	missing := filepath.Join(dir, "missing")
	for name, files := range map[string][3]string{
		"missing CA":        {missing, "", ""},
		"CA without a cert": {keyFile, "", ""},
		"cert without key":  {"", certFile, ""},
		"key without cert":  {"", "", keyFile},
		"missing key":       {"", certFile, missing},
	} {
		if _, err := LoadTLSCredentials(files[0], files[1], files[2], ""); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := LoadTLSCredentials("", "", "", ""); err != nil {
		t.Errorf("no settings: %v", err)
	}
}

package transport

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"os"
	"time"

	"google.golang.org/grpc/credentials"
)

// LoadTLSCredentials builds the credentials to dial core-api over TLS. Every
// setting is optional: without caFile the system's CAs verify the server,
// without certFile and keyFile no client certificate is sent, and without
// serverName the dialed host is the name to verify.
func LoadTLSCredentials(caFile, certFile, keyFile, serverName string) (credentials.TransportCredentials, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: serverName}
	if caFile != "" {
		caPEM, err := os.ReadFile(caFile)
		if err != nil {
			return nil, fmt.Errorf("read CA file: %w", err)
		}
		cfg.RootCAs = x509.NewCertPool()
		if !cfg.RootCAs.AppendCertsFromPEM(caPEM) {
			return nil, fmt.Errorf("CA file %s holds no PEM certificate", caFile)
		}
	}
	if (certFile == "") != (keyFile == "") {
		return nil, errors.New("a client certificate needs both its certificate and its key file")
	}
	if certFile != "" {
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			return nil, fmt.Errorf("load client certificate: %w", err)
		}
		cfg.Certificates = []tls.Certificate{cert}
	}
	return credentials.NewTLS(cfg), nil
}

// WatchAndReload polls cert file mtimes every 30s and calls onReload when any file changes.
// Caller should re-create transport credentials and re-dial in onReload.
// Stops when ctx is cancelled. No-op if onReload is nil.
func WatchAndReload(ctx context.Context, caFile, certFile, keyFile string, onReload func()) {
	if onReload == nil {
		return
	}
	files := []string{caFile, certFile, keyFile}
	mtime := func(p string) time.Time {
		fi, err := os.Stat(p)
		if err != nil {
			return time.Time{}
		}
		return fi.ModTime()
	}
	last := make(map[string]time.Time, len(files))
	for _, f := range files {
		if f != "" {
			last[f] = mtime(f)
		}
	}
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			changed := false
			for _, f := range files {
				if f == "" {
					continue
				}
				cur := mtime(f)
				if !cur.Equal(last[f]) {
					changed = true
					last[f] = cur
				}
			}
			if changed {
				onReload()
			}
		}
	}
}

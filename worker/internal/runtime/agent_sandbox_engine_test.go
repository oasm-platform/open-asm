package runtime

import (
	"context"
	"path/filepath"
	goruntime "runtime"
	"testing"
)

// Only a missing socket or pipe means that there is no engine. Everything else
// is an engine that does not work, and must not move commands to the host.
func TestIsEngineAbsent(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	for name, tc := range map[string]struct {
		host, certPath string
		windowsOnly    bool
		absent         bool
	}{
		"no socket":               {host: "unix://" + missing, absent: true},
		"no socket, no certs":     {host: "unix://" + missing, certPath: missing, absent: true},
		"certificates missing":    {host: "tcp://127.0.0.1:1", certPath: missing},
		"nothing listens":         {host: "tcp://127.0.0.1:1"},
		"no pipe":                 {host: "npipe:////./pipe/oasm-test-missing", windowsOnly: true, absent: true},
		"pipe, no certificates":   {host: "npipe:////./pipe/oasm-test-missing", certPath: missing, windowsOnly: true},
		"not a valid engine host": {host: "docker.sock"},
	} {
		t.Run(name, func(t *testing.T) {
			if tc.windowsOnly && goruntime.GOOS != "windows" {
				t.Skip("named pipes are a Windows feature")
			}
			t.Setenv("WORKER_DOCKER_HOST", tc.host)
			t.Setenv("DOCKER_CERT_PATH", tc.certPath)
			_, err := NewSandboxEngine(context.Background(), nil)
			if err == nil {
				t.Fatal("want an error")
			}
			if got := IsEngineAbsent(err); got != tc.absent {
				t.Errorf("IsEngineAbsent(%v) = %v, want %v", err, got, tc.absent)
			}
		})
	}
}

package worker

import (
	"testing"

	"golang.org/x/sys/unix"

	"oasm-worker/internal/config"
)

// The CA key lives only in memory; a same-user agent command must not be
// able to read that memory through /proc or ptrace.
func TestLoadInterceptionCAMakesWorkerNonDumpable(t *testing.T) {
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 1, 0, 0, 0); err != nil {
		t.Fatal(err)
	}
	ca, _ := loadInterceptionCA(&config.Config{}, &testLogger{})
	if ca == nil {
		t.Skip("no system CA bundle on this host")
	}
	if v, _ := unix.PrctlRetInt(unix.PR_GET_DUMPABLE, 0, 0, 0, 0); v != 0 {
		t.Fatalf("dumpable = %d after creating the CA, want 0", v)
	}
}

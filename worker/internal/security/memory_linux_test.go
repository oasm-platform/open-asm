package security

import (
	"testing"

	"golang.org/x/sys/unix"
)

func TestProtectProcessMemoryClearsDumpable(t *testing.T) {
	if err := ProtectProcessMemory(); err != nil {
		t.Fatal(err)
	}
	v, err := unix.PrctlRetInt(unix.PR_GET_DUMPABLE, 0, 0, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if v != 0 {
		t.Fatalf("dumpable = %d, want 0", v)
	}
}

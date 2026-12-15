package filelock

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestTryLockExcludesSecondHolderUntilUnlock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "slot.lock")
	first, err := TryLock(path)
	if err != nil {
		t.Fatalf("first TryLock: %v", err)
	}
	if _, err := TryLock(path); !errors.Is(err, ErrLocked) {
		t.Fatalf("second TryLock err = %v, want ErrLocked", err)
	}
	if err := first.Unlock(); err != nil {
		t.Fatalf("Unlock: %v", err)
	}
	again, err := TryLock(path)
	if err != nil {
		t.Fatalf("TryLock after Unlock: %v", err)
	}
	_ = again.Unlock()
}

func TestUnlockIsNilSafeAndIdempotent(t *testing.T) {
	var nilLock *Lock
	if err := nilLock.Unlock(); err != nil {
		t.Fatalf("nil Unlock: %v", err)
	}
	l, err := TryLock(filepath.Join(t.TempDir(), "x.lock"))
	if err != nil {
		t.Fatalf("TryLock: %v", err)
	}
	_ = l.Unlock()
	if err := l.Unlock(); err != nil {
		t.Fatalf("second Unlock: %v", err)
	}
}

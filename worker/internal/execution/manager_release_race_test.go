package execution

import (
	"context"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// Issue #1012: a cancel for a released execution must not remove the warm
// container another execution has already taken over.
func TestKillOfAReleasedExecutionSparesTheReusedContainer(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	spec := JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0", WorkspaceID: "ws-1"}

	n, err := m.Submit(context.Background(), spec)
	if err != nil {
		t.Fatalf("Submit N: %v", err)
	}

	var reused string
	var killErr error
	interleave := func() {
		id, err := m.Submit(context.Background(), spec)
		if err != nil {
			t.Errorf("Submit M: %v", err)
			return
		}
		reused = id
		killErr = m.Kill(context.Background(), n)
	}
	// The window is the moment the container turns idle. If Release still
	// holds mu there, M and the cancel can only run once Release is done.
	deferred := false
	m.afterReleaseToIdle = func() {
		if !m.mu.TryLock() {
			deferred = true
			return
		}
		m.mu.Unlock()
		interleave()
	}

	if err := m.Release(context.Background(), n); err != nil {
		t.Fatalf("Release N: %v", err)
	}
	if deferred {
		interleave()
	}

	if reused == "" {
		t.Fatal("M never ran")
	}
	if rt.CreateCallCount() != 1 {
		t.Fatalf("containers created = %d, want 1 (M reuses N's)", rt.CreateCallCount())
	}
	if rt.LiveCount() != 1 {
		t.Fatal("the cancel of released N removed the container now serving M")
	}
	if killErr == nil {
		t.Fatal("Kill of a released execution must report it gone")
	}
	if _, err := m.Inspect(context.Background(), reused); err != nil {
		t.Fatalf("M no longer tracked: %v", err)
	}
}

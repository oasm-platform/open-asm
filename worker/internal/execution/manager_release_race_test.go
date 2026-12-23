package execution

import (
	"context"
	"errors"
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

// The connector Done path (ReleaseToIdle) hands the container back while the
// drain still tracks N. A cancel of N after M took the container must leave
// M's container alone.
func TestKillAfterReleaseToIdleSparesTheReusedContainer(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	spec := JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0", WorkspaceID: "ws-1"}

	n, err := m.Submit(context.Background(), spec)
	if err != nil {
		t.Fatalf("Submit N: %v", err)
	}
	m.ReleaseToIdle(n)
	reused, err := m.Submit(context.Background(), spec)
	if err != nil {
		t.Fatalf("Submit M: %v", err)
	}
	if rt.CreateCallCount() != 1 {
		t.Fatalf("containers created = %d, want 1 (M reuses N's)", rt.CreateCallCount())
	}

	killErr := m.Kill(context.Background(), n)

	if rt.LiveCount() != 1 {
		t.Fatal("the cancel of finished N removed the container now serving M")
	}
	if !errors.Is(killErr, ErrNotFound) {
		t.Fatalf("Kill = %v, want ErrNotFound: N had already finished", killErr)
	}
	if _, err := m.Inspect(context.Background(), n); err == nil {
		t.Fatal("N still tracked after the Kill")
	}
	if _, err := m.Inspect(context.Background(), reused); err != nil {
		t.Fatalf("M no longer tracked: %v", err)
	}
	if err := m.Release(context.Background(), n); err != nil {
		t.Fatalf("drain Release of N: %v", err)
	}
	if rt.LiveCount() != 1 || m.IsIdle(reused) {
		t.Fatal("the drain's Release of N touched M's container")
	}
}

// A Kill of an idle container that still belongs to N removes it: no other
// execution uses it yet.
func TestKillAfterReleaseToIdleRemovesTheStillIdleContainer(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	n, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatalf("Submit N: %v", err)
	}
	m.ReleaseToIdle(n)

	if err := m.Kill(context.Background(), n); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if rt.LiveCount() != 0 {
		t.Fatal("the idle container of cancelled N was kept")
	}
}

// A cancel racing normal completion is not a failure: callers tell it apart.
func TestKillOfAnUnknownExecutionIsErrNotFound(t *testing.T) {
	m := NewManager(runtime.NewFakeRuntime(), 0)
	if err := m.Kill(context.Background(), "exec-404"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Kill = %v, want ErrNotFound", err)
	}
	if err := m.Cancel(context.Background(), "exec-404"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Cancel = %v, want ErrNotFound", err)
	}
}

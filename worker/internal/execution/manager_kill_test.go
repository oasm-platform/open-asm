package execution

import (
	"context"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// Kill skips the graceful stop: a stopped-with-grace scan keeps probing its
// target for the whole grace period.
func TestKillRemovesTheContainerWithoutGracefulStop(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 2)
	id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0"})
	if err != nil {
		t.Fatalf("Submit: %v", err)
	}

	if err := m.Kill(context.Background(), id); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if rt.CancelCallCount() != 0 {
		t.Fatalf("graceful stop called %d times, want none", rt.CancelCallCount())
	}
	if rt.LiveCount() != 0 {
		t.Fatal("container not removed")
	}
	if _, ok := m.ExecToken(id); ok {
		t.Fatal("token must be deleted after Kill (single-use)")
	}
	if err := m.Kill(context.Background(), id); err == nil {
		t.Fatal("a second Kill must report the execution gone")
	}
}

// Cleanup only logs a failed forced removal, so Kill checks that the container
// is gone and falls back to the graceful stop when it still runs.
func TestKillStopsAContainerTheForcedRemovalLeftRunning(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 2)
	id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0"})
	if err != nil {
		t.Fatalf("Submit: %v", err)
	}
	rt.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Running: true} })

	if err := m.Kill(context.Background(), id); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if rt.CancelCallCount() != 1 {
		t.Fatalf("graceful stop called %d times, want 1 as the fallback", rt.CancelCallCount())
	}
}

// A killed pooled container is never handed to a later job.
func TestKillEvictsThePooledContainer(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	spec := JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0", WorkspaceID: "ws-1"}
	id, err := m.Submit(context.Background(), spec)
	if err != nil {
		t.Fatalf("Submit: %v", err)
	}
	if err := m.Kill(context.Background(), id); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if _, err := m.Submit(context.Background(), spec); err != nil {
		t.Fatalf("second Submit: %v", err)
	}
	if rt.CreateCallCount() != 2 {
		t.Fatalf("creates = %d, want a fresh container after the kill", rt.CreateCallCount())
	}
}

package execution

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/docker/docker/errdefs"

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

func submitForKill(t *testing.T) (*runtime.FakeRuntime, *Manager, string) {
	t.Helper()
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 2)
	id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0"})
	if err != nil {
		t.Fatalf("Submit: %v", err)
	}
	return rt, m, id
}

// A failed check proves nothing: the removal is retried, not assumed done.
func TestKillRetriesTheRemovalWhenTheCheckFails(t *testing.T) {
	rt, m, id := submitForKill(t)
	calls := 0
	rt.SetInspectErr(func() error {
		calls++
		if calls == 1 {
			return context.DeadlineExceeded
		}
		return nil
	})

	if err := m.Kill(context.Background(), id); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if n := rt.CleanupCallCount(); n != 2 {
		t.Fatalf("forced removals = %d, want 2", n)
	}
	if rt.CancelCallCount() != 0 {
		t.Fatal("a graceful stop only repeats the failed kill, slower")
	}
}

func TestKillTakesANotFoundContainerAsRemoved(t *testing.T) {
	rt, m, id := submitForKill(t)
	rt.SetInspectErr(func() error { return errdefs.NotFound(errors.New("no such container")) })

	if err := m.Kill(context.Background(), id); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if n := rt.CleanupCallCount(); n != 1 {
		t.Fatalf("forced removals = %d, want 1", n)
	}
}

// Callers log Kill's error: a container still scanning must not go unseen.
func TestKillReportsAContainerItCouldNotStop(t *testing.T) {
	rt, m, id := submitForKill(t)
	rt.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Running: true} })

	err := m.Kill(context.Background(), id)
	if err == nil || !strings.Contains(err.Error(), "fake-1") {
		t.Fatalf("Kill = %v, want an error naming the container", err)
	}
	if n := rt.CleanupCallCount(); n != 3 {
		t.Fatalf("forced removals = %d, want 3 (the last after the graceful stop)", n)
	}
	if n := rt.CancelCallCount(); n != 1 {
		t.Fatalf("graceful stop fallbacks = %d, want 1", n)
	}
}

// A forced removal the engine refuses can leave the scan running while a
// plain stop still works.
func TestKillFallsBackToAGracefulStop(t *testing.T) {
	for name, checkFails := range map[string]bool{"still running": false, "state unknown": true} {
		t.Run(name, func(t *testing.T) {
			rt, m, id := submitForKill(t)
			if checkFails {
				rt.SetInspectErr(func() error {
					if rt.CancelCallCount() == 0 {
						return context.DeadlineExceeded
					}
					return nil
				})
			} else {
				rt.SetInspectFn(func() runtime.InspectResult {
					return runtime.InspectResult{Running: rt.CancelCallCount() == 0}
				})
			}

			if err := m.Kill(context.Background(), id); err != nil {
				t.Fatalf("Kill: %v", err)
			}
			if n := rt.CancelCallCount(); n != 1 {
				t.Fatalf("graceful stops = %d, want 1", n)
			}
		})
	}
}

// DockerRuntime.Create already started the container, so a Start that fails
// on a cancelled ctx must still remove it, pool or not.
func TestSubmitRemovesThePooledContainerWhenStartFails(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	rt.StartErr = context.Canceled
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))

	_, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0.0", WorkspaceID: "ws-1"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Submit = %v, want the Start error", err)
	}
	if rt.LiveCount() != 0 {
		t.Fatal("container left running after the failed Start")
	}
}

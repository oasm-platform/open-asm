package execution

import (
	"context"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// A container that outlives the worker is up forever: shutdown removes the
// idle ones, the ones still working and the ones an earlier removal left.
func TestShutdownRemovesEveryContainer(t *testing.T) {
	for name, pooled := range map[string]bool{"warm pool": true, "one per execution": false} {
		t.Run(name, func(t *testing.T) {
			rt := &flakyRemovals{FakeRuntime: runtime.NewFakeRuntime()}
			m := NewManager(rt, 0)
			if pooled {
				m.SetPool(NewPoolManager(time.Minute, 5, 1))
			}
			ctx := context.Background()
			var ids []string
			for range 3 {
				id, err := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "nuclei:1"})
				if err != nil {
					t.Fatal(err)
				}
				ids = append(ids, id)
			}
			rt.broken = true
			_ = m.Cancel(ctx, ids[0]) // refused: only the retry knows it now
			rt.heal()
			_ = m.Release(ctx, ids[1]) // idle, or gone without a pool

			m.Shutdown(ctx)

			if rt.left() != 0 || m.ActiveCount() != 0 {
				t.Fatalf("%d containers and %d executions left", rt.left(), m.ActiveCount())
			}
			if _, ok := m.ExecToken(ids[2]); ok {
				t.Fatal("an execution's token outlived its container")
			}
		})
	}
}

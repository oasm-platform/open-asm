package execution

import (
	"context"
	"errors"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// A SweepLoop tick lands while Submit is still inside rt.Create (image pull,
// minutes on a cold image) or rt.Start: the execution is not in m.execs yet,
// but its container already carries the token, so GC must keep it or the
// connector's Register and proxy auth fail.
func TestTokenGCKeepsSubmitInFlight(t *testing.T) {
	for _, phase := range []string{"create", "start"} {
		t.Run(phase, func(t *testing.T) {
			var m *Manager
			rt := &fakeEgressRT{}
			if phase == "create" {
				rt.createFn = func(context.Context, runtime.JobSpec, runtime.RuntimeOpts) (runtime.Handle, error) {
					m.gcEgressTokens()
					return runtime.Handle{ID: "c-1", Name: "c-1"}, nil
				}
			} else {
				rt.startFn = func(context.Context, runtime.Handle) error {
					m.gcEgressTokens()
					return nil
				}
			}
			m = NewManager(rt, 0)
			m.SetPool(NewPoolManager(time.Minute, 4, 1))
			id, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x"})
			if err != nil {
				t.Fatalf("submit: %v", err)
			}
			tok, ok := m.ExecToken(id)
			if !ok {
				t.Fatalf("token of %s dropped by GC during %s", id, phase)
			}
			if _, ok := m.ProxyAuth(tok); !ok {
				t.Fatal("running execution's token must authenticate proxy traffic")
			}
		})
	}
}

// A failed Submit must not leave its ID pinned against GC.
func TestTokenGCForgetsFailedSubmit(t *testing.T) {
	rt := &fakeEgressRT{createFn: func(context.Context, runtime.JobSpec, runtime.RuntimeOpts) (runtime.Handle, error) {
		return runtime.Handle{}, errors.New("pull failed")
	}}
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	if _, err := m.Submit(context.Background(), JobSpec{Tool: "nuclei", Image: "img:x"}); err == nil {
		t.Fatal("submit must fail")
	}
	m.mu.Lock()
	n := len(m.pending)
	m.mu.Unlock()
	if n != 0 {
		t.Fatalf("pending = %d after failed Submit, want 0", n)
	}
}

// gcEgressTokens must be reachable from the sweep path: simulate
// SweepLoop tick semantics — sweep + GC drops the adopted token but keeps
// the creator token while its container lives.
func TestSweepTickRunsTokenGC(t *testing.T) {
	m := newEgressManager()
	ctx := context.Background()
	id1, _ := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "img:x"})
	tok1, _ := m.ExecToken(id1)
	if err := m.Release(ctx, id1); err != nil {
		t.Fatal(err)
	}
	id2, _ := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "img:x"})
	tok2, _ := m.ExecToken(id2)
	if err := m.Release(ctx, id2); err != nil {
		t.Fatal(err)
	}
	// Simulate one SweepLoop tick: sweep (nothing due) + GC.
	for _, e := range m.pool.Sweep(time.Now()) {
		m.sweepContainer(e)
	}
	m.gcEgressTokens()
	if _, ok := m.ProxyAuth(tok2); ok {
		t.Fatal("sweep-tick GC must drop released adopted token")
	}
	if _, ok := m.ProxyAuth(tok1); !ok {
		t.Fatal("sweep-tick GC must keep the pooled creator token")
	}
}

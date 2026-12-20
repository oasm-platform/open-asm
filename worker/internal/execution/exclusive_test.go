package execution

import (
	"context"
	"slices"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// An exclusive container (an agent browser session) serves one execution:
// it never takes over a warm container, Release removes it, and no later job
// can reuse it.
func TestSubmitExclusiveIsNeverPooled(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	ctx := context.Background()
	agent := JobSpec{Tool: "browser", Image: "img:x", Lane: AgentLane}

	id1, err := m.Submit(ctx, agent)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.Release(ctx, id1); err != nil { // idle, reusable
		t.Fatal(err)
	}
	excl := agent
	excl.Exclusive = true
	id2, err := m.Submit(ctx, excl)
	if err != nil {
		t.Fatal(err)
	}
	if rt.CreateCallCount() != 2 {
		t.Fatal("an exclusive execution took over a warm container")
	}
	if err := m.Release(ctx, id2); err != nil {
		t.Fatal(err)
	}
	if rt.CancelCallCount() != 1 || rt.CancelCalls[0] != "fake-2" {
		t.Fatalf("Release of an exclusive execution must remove its container, stopped %v", rt.CancelCalls)
	}
	// The idle fake-1 is reused; fake-2 is gone, so a second job needs a new one.
	for range 2 {
		if _, err := m.Submit(ctx, agent); err != nil {
			t.Fatal(err)
		}
	}
	if rt.CreateCallCount() != 3 {
		t.Fatalf("created %d containers, want 3 (the exclusive one is never reused)", rt.CreateCallCount())
	}
}

func TestSubmitPassesContainerOverrides(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	m := NewManager(rt, 0)
	spec := JobSpec{
		Tool: "browser", Image: "img:x", Lane: AgentLane, Exclusive: true,
		Entrypoint: []string{"/obscura", "serve"},
		Env:        []string{"A=1"},
		Labels:     map[string]string{"oasm.browser-session": "b-1"},
		ProxyEnv:   "OBSCURA_PROXY",
	}
	if _, err := m.Submit(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	got := rt.CreateSpecs[0]
	if !got.Exclusive || !slices.Equal(got.Entrypoint, spec.Entrypoint) || !slices.Equal(got.Env, spec.Env) ||
		got.Labels["oasm.browser-session"] != "b-1" || got.ProxyEnv != "OBSCURA_PROXY" || got.Lane != AgentLane {
		t.Fatalf("runtime spec = %+v", got)
	}
}

// A browser session container whose Start fails (usually the caller's ctx
// ending) is outside the pool, so Submit itself must remove it.
func TestSubmitExclusiveStartFailureRemovesContainer(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	rt.StartErr = context.Canceled
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 4, 1))
	spec := JobSpec{Tool: "browser", Image: "img:x", Lane: AgentLane, Exclusive: true, NoConnector: true}

	if _, err := m.Submit(context.Background(), spec); err == nil {
		t.Fatal("Submit succeeded with a failing Start")
	}
	if rt.CreateCallCount() != 1 || rt.LiveCount() != 0 || rt.CancelCallCount() != 1 {
		t.Fatalf("creates=%d live=%d cancels=%d, want the container stopped and removed", rt.CreateCallCount(), rt.LiveCount(), rt.CancelCallCount())
	}
	if m.ActiveCount() != 0 {
		t.Fatalf("active executions = %d", m.ActiveCount())
	}
}

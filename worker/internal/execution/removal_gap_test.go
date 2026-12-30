package execution

import (
	"context"
	"errors"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

type slowStop struct {
	*runtime.FakeRuntime
	entered chan struct{}
	hold    chan struct{}
}

func (s *slowStop) Cancel(ctx context.Context, h runtime.Handle) error {
	select {
	case s.entered <- struct{}{}:
	default:
	}
	<-s.hold
	return s.FakeRuntime.Cancel(ctx, h)
}

func TestShutdownFindsContainersOfARunningSweep(t *testing.T) {
	rt := &slowStop{FakeRuntime: runtime.NewFakeRuntime(), entered: make(chan struct{}, 1), hold: make(chan struct{})}
	defer close(rt.hold)
	m := NewManager(rt, 0)
	m.SetPool(NewPoolManager(time.Minute, 5, 1))
	ctx := context.Background()
	var ids []string
	for range 4 {
		id, err := m.Submit(ctx, JobSpec{Tool: "nuclei", Image: "nuclei:1"})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	for _, id := range ids {
		_ = m.Release(ctx, id)
	}
	go m.sweep(ctx, time.Now().Add(time.Hour))
	<-rt.entered
	m.Shutdown(ctx)
	if n := rt.LiveCount(); n != 0 {
		t.Fatalf("%d of 4 containers left running after Shutdown returned", n)
	}
}

type deadStream struct{}

func (deadStream) BindExec(string, string)          {}
func (deadStream) ReleaseExec(string)               {}
func (deadStream) AdoptStream(string, string) error { return errors.New("no live stream") }

func TestContainerWithADeadStreamIsAlwaysRemoved(t *testing.T) {
	for _, how := range []string{"budget full", "create fails"} {
		t.Run(how, func(t *testing.T) {
			rt := runtime.NewFakeRuntime()
			m := NewManager(rt, 0)
			p := NewPoolManager(time.Minute, 5, 1)
			p.SetResourceBudget(500, 0) // one default container
			m.SetPool(p)
			m.SetStreamBinder(deadStream{})
			ctx := context.Background()
			a, err := m.Submit(ctx, JobSpec{Tool: "a", Image: "a:1"})
			if err != nil {
				t.Fatal(err)
			}
			_ = m.Release(ctx, a) // the drain, right after the stream died
			if how == "budget full" {
				if _, err := m.Submit(ctx, JobSpec{Tool: "b", Image: "b:1"}); err != nil {
					t.Fatal(err)
				}
			} else {
				rt.CreateErr = errors.New("cancelled")
			}
			if _, err := m.Submit(ctx, JobSpec{Tool: "a", Image: "a:1"}); err == nil {
				t.Fatal("the replacement must be refused")
			}
			m.ContainerDown(a) // the server's notification comes second
			m.sweep(ctx, time.Now().Add(time.Hour))
			m.Shutdown(ctx)
			if n := rt.LiveCount(); n != 0 {
				t.Fatalf("%d container(s) left after sweep and Shutdown", n)
			}
		})
	}
}

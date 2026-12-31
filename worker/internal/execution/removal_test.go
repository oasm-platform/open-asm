package execution

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// flakyRemovals refuses every removal until healed, and records the
// containers that exist.
type flakyRemovals struct {
	*runtime.FakeRuntime
	mu       sync.Mutex
	broken   bool
	attempts int
	running  []string
	// leftover makes Create fail and hand back the container it left.
	leftover bool
}

func (f *flakyRemovals) Create(ctx context.Context, spec runtime.JobSpec, opts runtime.RuntimeOpts) (runtime.Handle, error) {
	h, err := f.FakeRuntime.Create(ctx, spec, opts)
	f.mu.Lock()
	defer f.mu.Unlock()
	if err == nil {
		f.running = append(f.running, h.ID)
	}
	if f.leftover {
		return h, errors.New("container start: engine gone")
	}
	return h, err
}

func (f *flakyRemovals) Cleanup(_ context.Context, h runtime.Handle) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.attempts++
	if f.broken {
		return errors.New("engine refused")
	}
	f.running = slices.DeleteFunc(f.running, func(id string) bool { return id == h.ID })
	return nil
}

func (f *flakyRemovals) heal() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.broken = false
}

func (f *flakyRemovals) left() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.running)
}

// Whichever path drops a container, a removal the engine refused is retried
// until the container is gone, with one error in the log.
func TestFailedRemovalIsRetried(t *testing.T) {
	spec := JobSpec{Tool: "nuclei", Image: "nuclei:1"}
	paths := map[string]struct {
		pool   bool
		create bool
		drop   func(m *Manager, id string)
	}{
		"cancel":           {drop: func(m *Manager, id string) { _ = m.Cancel(context.Background(), id) }},
		"release, no pool": {drop: func(m *Manager, id string) { _ = m.Release(context.Background(), id) }},
		"cancel in a pool": {pool: true, drop: func(m *Manager, id string) { _ = m.Cancel(context.Background(), id) }},
		"stream down":      {pool: true, drop: func(m *Manager, id string) { m.ContainerDown(id) }},
		"idle sweep": {pool: true, drop: func(m *Manager, id string) {
			_ = m.Release(context.Background(), id)
			m.sweep(context.Background(), time.Now().Add(time.Hour))
		}},
		"failed create": {create: true},
	}
	for name, path := range paths {
		t.Run(name, func(t *testing.T) {
			rt := &flakyRemovals{FakeRuntime: runtime.NewFakeRuntime(), broken: true, leftover: path.create}
			m := NewManager(rt, 0)
			log := &recorderLogger{}
			m.SetLogger(log)
			if path.pool {
				m.SetPool(NewPoolManager(time.Minute, 1, 1))
			}
			id, err := m.Submit(context.Background(), spec)
			if (err != nil) != path.create {
				t.Fatalf("Submit: %v", err)
			}
			if path.drop != nil {
				path.drop(m, id)
			}
			m.sweep(context.Background(), time.Now())
			if rt.left() != 1 {
				t.Fatalf("%d containers while the engine refuses, want 1", rt.left())
			}

			rt.heal()
			m.sweep(context.Background(), time.Now())
			if rt.left() != 0 {
				t.Fatal("the container outlived a working engine")
			}
			attempts := rt.attempts
			m.sweep(context.Background(), time.Now())
			if rt.attempts != attempts {
				t.Fatal("a removed container is removed again")
			}
			if errs := strings.Count(strings.Join(log.errMsgs, "\n"), "could not be removed"); errs != 1 {
				t.Fatalf("%d errors logged, want 1: %q", errs, log.errMsgs)
			}
		})
	}
}

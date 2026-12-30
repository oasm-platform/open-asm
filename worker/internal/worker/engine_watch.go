package worker

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"oasm-worker/internal/runtime"
)

// Container engine check timing; variables so tests can shorten them.
var (
	engineCheckInterval = 10 * time.Second
	enginePingTimeout   = 5 * time.Second
)

const orphanReconcileTimeout = 30 * time.Second

type containerEngine interface {
	orphanReconciler
	Ping(ctx context.Context) error
	ProbeCPUQuota(ctx context.Context)
}

// engineWatch knows whether the container engine answers. Every job needs a
// container, so a worker without an engine must not claim any: it would fail
// them one after the other.
type engineWatch struct {
	engine containerEngine
	log    *TuiLogger
	// owner is the identity a previous run stamped its containers with; a join
	// may give this process a new one.
	owner string
	// onChange hears of every change after start.
	onChange func(up bool)

	up atomic.Bool
	mu sync.Mutex // one check at a time
	// reconciled is set once a previous run's containers were cleaned up.
	reconciled bool
}

// start runs the first check, which decides the worker's initial state.
func (w *engineWatch) start(ctx context.Context) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.ping(ctx); err != nil {
		w.log.Error("container engine not reachable: no jobs are claimed until it is. Upstream proxies, the agent browser and the agent sandbox stay off until the worker is restarted: %v", err)
		return
	}
	w.recover(ctx)
	w.up.Store(true)
}

// check asks the engine now and reports whether jobs can run.
func (w *engineWatch) check(ctx context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	err := w.ping(ctx)
	if ctx.Err() != nil || (err == nil) == w.up.Load() {
		return w.up.Load()
	}
	if err != nil {
		w.log.Error("container engine lost: no jobs are claimed until it is back: %v", err)
	} else {
		w.recover(ctx)
		w.log.Success("container engine is back: claiming jobs again")
	}
	w.up.Store(err == nil)
	if w.onChange != nil {
		w.onChange(err == nil)
	}
	return err == nil
}

func (w *engineWatch) ping(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, enginePingTimeout)
	defer cancel()
	return w.engine.Ping(ctx)
}

// recover does what needs an engine and may have been missed without one.
func (w *engineWatch) recover(ctx context.Context) {
	w.engine.ProbeCPUQuota(ctx)
	if !w.reconciled {
		w.reconciled = reconcileStartupOrphans(ctx, w.engine, w.owner, orphanReconcileTimeout).Err == nil
	}
}

// run keeps checking until ctx ends: a worker with nothing to claim still has
// to report its state.
func (w *engineWatch) run(ctx context.Context) {
	ticker := time.NewTicker(engineCheckInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.check(ctx)
		}
	}
}

var _ containerEngine = (*runtime.DockerRuntime)(nil)

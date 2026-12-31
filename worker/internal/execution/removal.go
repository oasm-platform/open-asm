package execution

import (
	"context"
	"fmt"
	"sync"

	"oasm-worker/internal/runtime"
)

// removalRetryParallel bounds how many failed removals are retried at once.
const removalRetryParallel = 4

// removal is a container on its way out, tracked until the engine confirms it
// is gone: by then no execution or pool entry names it any more.
type removal struct {
	handle runtime.Handle
	// running counts the attempts in flight; the retry loop leaves those alone.
	running int
	failed  bool
}

// removeContainer removes a container, after a graceful stop if asked for one.
// A removal that fails is logged once and retried by SweepLoop until it works.
func (m *Manager) removeContainer(ctx context.Context, h runtime.Handle, graceful bool) error {
	m.beginRemoval(h)
	if graceful {
		if err := m.rt.Cancel(ctx, h); err != nil && !runtime.IsNotFound(err) {
			m.logError(fmt.Sprintf("container %s: graceful stop failed", h.ID), err)
		}
	}
	err := m.rt.Cleanup(ctx, h)
	m.endRemoval(h, err)
	return err
}

func (m *Manager) beginRemoval(h runtime.Handle) {
	m.removeMu.Lock()
	defer m.removeMu.Unlock()
	r, ok := m.removing[h.ID]
	if !ok {
		r = &removal{handle: h}
		m.removing[h.ID] = r
	}
	r.running++
}

func (m *Manager) endRemoval(h runtime.Handle, err error) {
	m.removeMu.Lock()
	r, tracked := m.removing[h.ID]
	first, recovered := false, false
	if tracked {
		r.running--
		first = err != nil && !r.failed
		recovered = err == nil && r.failed
		r.failed = r.failed || err != nil
		if err == nil {
			delete(m.removing, h.ID)
		}
	}
	m.removeMu.Unlock()
	if first {
		m.logError(fmt.Sprintf("container %s could not be removed, trying again until it is", h.ID), err)
	}
	if recovered {
		m.logInfo("container %s removed after a failed attempt", h.ID)
	}
}

// retryRemovals tries every removal that failed again. No graceful stop: the
// first attempt had one, and nobody waits for the container.
func (m *Manager) retryRemovals(ctx context.Context) {
	m.removeMu.Lock()
	var due []runtime.Handle
	for _, r := range m.removing {
		if r.running == 0 {
			due = append(due, r.handle)
		}
	}
	m.removeMu.Unlock()

	slots := make(chan struct{}, removalRetryParallel)
	var wg sync.WaitGroup
	for _, h := range due {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			rctx, cancel := context.WithTimeout(ctx, killCheckTimeout)
			defer cancel()
			_ = m.removeContainer(rctx, h, false)
		})
	}
	wg.Wait()
}

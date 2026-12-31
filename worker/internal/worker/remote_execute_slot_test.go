//go:build !windows

package worker

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"oasm-worker/internal/egress"
)

// chainingSender starts the next command from inside the final result of the
// one it reports, as core may: it reacts to EXIT before the call returns.
type chainingSender struct {
	recordingSender
	next func()
}

func (s *chainingSender) SendExit(ctx context.Context, code int32) error {
	s.next()
	return s.recordingSender.SendExit(ctx, code)
}

func (s *chainingSender) SendError(ctx context.Context, msg string) error {
	s.next()
	return s.recordingSender.SendError(ctx, msg)
}

func TestSlotIsFreeWhenACommandsResultIsSent(t *testing.T) {
	shrink(t, &agentCommandTimeout, 300*time.Millisecond)
	for name, c := range map[string]struct {
		sandbox agentCommandSandbox
		command string
	}{
		"host, exit":     {nil, "true"},
		"host, error":    {nil, "sleep 5"},
		"sandbox, exit":  {&fakeSandbox{}, "true"},
		"sandbox, error": {&fakeSandbox{err: errors.New("boom")}, "true"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newCommandRunner(1, t.TempDir(), t.TempDir(), c.sandbox, nil, make(chan TuiEvent, 64))
			second := &recordingSender{}
			var free, inFlight int
			first := &chainingSender{next: func() {
				r.sessions.mu.Lock()
				inFlight = r.sessions.live["s1"].inFlight
				r.sessions.mu.Unlock()
				free = cap(r.slots) - len(r.slots)
				r.start(context.Background(), second, "s2", "true", false)
			}}
			r.start(context.Background(), first, "s1", c.command, false)
			// stop refuses new commands: the next one must be through first
			waitUntil(t, func() bool {
				second.mu.Lock()
				defer second.mu.Unlock()
				return len(second.exits)+len(second.errs) > 0
			})
			r.stop()

			if free != 1 || inFlight != 0 {
				t.Errorf("when the result was sent: %d slots free, %d commands in the session; want 1 and 0", free, inFlight)
			}
			if slices.Contains(second.errs, "server busy") || len(second.exits)+len(second.errs) != 1 {
				t.Errorf("next command: exits=%v errs=%v, want it accepted", second.exits, second.errs)
			}
			if len(r.slots) != 0 {
				t.Errorf("%d slots still taken after every command ended", len(r.slots))
			}
		})
	}
}

// EXIT waits for the command's request log, the slot does not.
func TestSlotIsFreeWhileTheRequestLogIsFlushed(t *testing.T) {
	var delivered atomic.Bool
	rec := egress.NewRecorder(egress.RecorderOptions{
		Interval: 10 * time.Millisecond,
		Send: func(context.Context, []egress.HTTPEvent, uint64) error {
			time.Sleep(700 * time.Millisecond)
			delivered.Store(true)
			return nil
		},
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go rec.Run(ctx)
	runs := egress.NewRunCredentials()
	p := &agentProxy{runs: runs, port: 4000, grpcHost: "core", recorder: rec}

	r := newCommandRunner(1, t.TempDir(), t.TempDir(), nil, p, make(chan TuiEvent, 64))
	s := &exitCheckingSender{runs: runs, rec: rec, delivered: &delivered}
	r.start(ctx, s, "s1", `printf '%s' "$HTTP_PROXY"`, false)
	waitUntil(t, func() bool { return len(r.slots) == 0 })
	if delivered.Load() {
		t.Error("the slot was held until the request log was delivered")
	}
	r.stop()
	if len(s.exits) != 1 || s.undeliveredAtExit {
		t.Errorf("exits = %v, sent before the request log = %v", s.exits, s.undeliveredAtExit)
	}
}

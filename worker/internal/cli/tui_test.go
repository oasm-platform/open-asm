package cli

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"

	"oasm-worker/internal/config"
	"oasm-worker/internal/tui"
	"oasm-worker/internal/worker"
)

// However the TUI ends, the process waits until the worker has stopped, and a
// worker that logs until the end, and after it, neither blocks nor panics.
func TestTUIWaitsForTheWorkerToStop(t *testing.T) {
	for name, end := range map[string]func(cancel func(), p *tea.Program){
		"signal":           func(cancel func(), _ *tea.Program) { cancel() },
		"user leaves":      func(_ func(), p *tea.Program) { p.Quit() },
		"terminal is gone": func(_ func(), p *tea.Program) { p.Kill() },
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			workerStopped := false
			start := func(ctx context.Context, events chan<- worker.TuiEvent) {
				<-ctx.Done()
				for range 500 { // more than the channel holds
					worker.Emit(events, worker.TuiEvent{Type: worker.EventError, Message: "stopping"})
				}
				time.Sleep(100 * time.Millisecond)
				workerStopped = true
				time.AfterFunc(10*time.Millisecond, func() {
					worker.Emit(events, worker.TuiEvent{Type: worker.EventError, Message: "late"})
				})
			}
			var out bytes.Buffer
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = runTUI(ctx, cancel, start, &out, func(events <-chan worker.TuiEvent) *tea.Program {
					p := tea.NewProgram(tui.NewModel(&config.Config{}, events), tea.WithInput(nil), tea.WithOutput(io.Discard), tea.WithoutSignalHandler())
					time.AfterFunc(100*time.Millisecond, func() { end(cancel, p) })
					return p
				})
			}()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("the process did not end")
			}
			if !workerStopped {
				t.Fatal("the process ended before the worker had stopped")
			}
			time.Sleep(50 * time.Millisecond)
		})
	}
}

// A worker that stops by itself (invalid settings) ends the TUI, which shows
// first why it stopped.
func TestTUIEndsWithTheWorker(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	start := func(_ context.Context, events chan<- worker.TuiEvent) {
		worker.NewTuiLogger(events, "Worker").Error("invalid-setting")
	}
	var screen bytes.Buffer
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = runTUI(ctx, cancel, start, io.Discard, func(events <-chan worker.TuiEvent) *tea.Program {
			return tea.NewProgram(tui.NewModel(&config.Config{}, events), tea.WithInput(nil), tea.WithOutput(&screen), tea.WithoutSignalHandler(), tea.WithWindowSize(120, 40))
		})
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the TUI stayed open without a worker")
	}
	if !strings.Contains(screen.String(), "invalid-setting") {
		t.Errorf("the reason was not shown: %q", screen.String())
	}
}

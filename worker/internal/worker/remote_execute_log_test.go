//go:build !windows

package worker

import (
	"context"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

// captureStderr returns what fn writes to os.Stderr.
func captureStderr(t *testing.T, fn func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	os.Stderr = w
	out := make(chan string)
	go func() {
		b, _ := io.ReadAll(r)
		out <- string(b)
	}()
	func() {
		defer func() {
			os.Stderr = old
			_ = w.Close()
		}()
		fn()
	}()
	return <-out
}

func runToEnd(t *testing.T, sandbox agentCommandSandbox, events chan<- TuiEvent, command string) {
	t.Helper()
	r := newCommandRunner(1, t.TempDir(), t.TempDir(), sandbox, nil, events)
	r.start(context.Background(), &recordingSender{}, "sess-log", command, false)
	r.stop()
}

// Commands and their output can hold credentials; a headless worker's log is
// kept longer and read by more people than the agent's conversation.
func TestHeadlessLogHoldsNoCommandTextOrOutput(t *testing.T) {
	const marker = "MARKER-7f3a"
	shrink(t, &agentCommandTimeout, time.Second)
	for name, c := range map[string]struct {
		sandbox agentCommandSandbox
		command string
		want    string
	}{
		"host, success":    {nil, "echo " + marker, "exit code 0"},
		"host, failure":    {nil, "echo " + marker + "; exit 3", "exit code 3"},
		"host, time limit": {nil, "echo " + marker + "; sleep 5", "timed out"},
		"sandbox, success": {&fakeSandbox{out: []string{marker}}, "echo " + marker, "exit code 0"},
		"sandbox, failure": {&fakeSandbox{out: []string{marker}, code: 3}, "echo " + marker, "exit code 3"},
		"sandbox, error":   {&fakeSandbox{out: []string{marker}, err: io.ErrUnexpectedEOF}, "echo " + marker, "unexpected EOF"},
	} {
		t.Run(name, func(t *testing.T) {
			log := captureStderr(t, func() { runToEnd(t, c.sandbox, nil, c.command) })
			if strings.Contains(log, marker) {
				t.Errorf("command text or output in the log:\n%s", log)
			}
			for _, want := range []string{"sess-log", c.want, " bytes of output"} {
				if !strings.Contains(log, want) {
					t.Errorf("no %q in the log:\n%s", want, log)
				}
			}
		})
	}
}

func TestTUIKeepsCommandTextAndOutput(t *testing.T) {
	events := make(chan TuiEvent, 64)
	runToEnd(t, nil, events, "echo $((40 + 2))")
	close(events)
	var command, output, completed bool
	for e := range events {
		command = command || e.SessionCommand == "echo $((40 + 2))"
		output = output || e.SessionOutput == "42\n"
		completed = completed || e.Message == "Command completed: echo $((40 + 2))"
	}
	if !command || !output || !completed {
		t.Fatalf("command shown = %v, output shown = %v, completion shown = %v", command, output, completed)
	}
}

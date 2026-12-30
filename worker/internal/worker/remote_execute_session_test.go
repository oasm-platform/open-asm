//go:build !windows

package worker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"google.golang.org/grpc"

	workerspb "oasm-worker/internal/gen/workers"
)

const (
	evCommand = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_COMMAND
	resExit   = workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_EXIT
	resStdout = workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_STDOUT
)

// drivenStreamServer sends the events a test hands it and ends the current
// stream when told to.
type drivenStreamServer struct {
	streamWorkerServer
	events chan *workerspb.RemoteExecuteSubscribeResponse
	hangUp chan struct{}
}

func newDrivenStreamServer() *drivenStreamServer {
	return &drivenStreamServer{events: make(chan *workerspb.RemoteExecuteSubscribeResponse, 32), hangUp: make(chan struct{})}
}

func (s *drivenStreamServer) RemoteExecuteSubscribe(_ *workerspb.RemoteExecuteSubscribeRequest, stream grpc.ServerStreamingServer[workerspb.RemoteExecuteSubscribeResponse]) error {
	for {
		select {
		case ev := <-s.events:
			if err := stream.Send(ev); err != nil {
				return err
			}
		case <-s.hangUp:
			return nil
		case <-stream.Context().Done():
			return nil
		}
	}
}

func (s *drivenStreamServer) command(id, sessionID, command string) {
	s.events <- &workerspb.RemoteExecuteSubscribeResponse{Id: id, SessionId: sessionID, Type: evCommand, Command: command}
}

func (s *drivenStreamServer) stdout(id string) string {
	var out strings.Builder
	for _, r := range s.resultsFor(id) {
		if r.Type == resStdout {
			out.Write(r.Data)
		}
	}
	return out.String()
}

func (s *drivenStreamServer) ended(id string) bool {
	rs := s.resultsFor(id)
	return len(rs) > 0 && rs[len(rs)-1].Type != resStdout
}

// startHostHandler runs the handler in host mode and returns its workspace
// root and a stop func that waits for it to return.
func startHostHandler(t *testing.T, srv *drivenStreamServer) (root string, stop func()) {
	t.Helper()
	client := joinedTestClient(t, srv)
	root = t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		startRemoteExecuteHandler(ctx, client, root, t.TempDir(), nil, nil, nil, nil,
			func(string, *workerspb.ToolRun, toolResultSender) {}, func(string) bool { return false })
	}()
	stop = sync.OnceFunc(func() {
		cancel()
		<-done
	})
	t.Cleanup(stop)
	return root, stop
}

func shrink(t *testing.T, v *time.Duration, d time.Duration) {
	t.Helper()
	old := *v
	*v = d
	t.Cleanup(func() { *v = old })
}

func TestHostSessionOutlivesItsStream(t *testing.T) {
	shrink(t, &sandboxIdleTTL, 200*time.Millisecond)
	srv := newDrivenStreamServer()
	root, _ := startHostHandler(t, srv)

	srv.command("c1", "s1", "echo ready; sleep 0.8; echo kept > f && cat f")
	waitUntil(t, func() bool { return srv.stdout("c1") == "ready\n" })
	srv.hangUp <- struct{}{}

	waitUntil(t, func() bool { return srv.ended("c1") })
	if out := srv.stdout("c1"); out != "ready\nkept\n" {
		t.Fatalf("output = %q: the command lost its directory with the stream", out)
	}
	waitUntil(t, func() bool {
		_, err := os.Stat(filepath.Join(root, "s1"))
		return os.IsNotExist(err)
	})
}

// More sessions than the sandbox cap: host sessions are only directories.
func TestHostSessionsAreNotCapped(t *testing.T) {
	srv := newDrivenStreamServer()
	startHostHandler(t, srv)
	for i := range maxLiveSandboxes + 4 {
		id := "c" + strconv.Itoa(i)
		srv.command(id, "s"+id, "true")
		waitUntil(t, func() bool { return srv.ended(id) })
		if rs := srv.resultsFor(id); rs[len(rs)-1].Type != resExit {
			t.Fatalf("command %d refused: %s", i, rs[len(rs)-1].Data)
		}
	}
}

func TestHostHandlerShutdownEndsCommandsBeforeTheirDirectory(t *testing.T) {
	srv := newDrivenStreamServer()
	root, stop := startHostHandler(t, srv)
	outside := filepath.Join(t.TempDir(), "lost")
	srv.command("c1", "s1", "echo ready; while :; do echo x > f || { echo lost > "+outside+"; exit; }; done")
	waitUntil(t, func() bool { return srv.stdout("c1") == "ready\n" })
	stop()

	if _, err := os.Stat(filepath.Join(root, "s1")); !os.IsNotExist(err) {
		t.Fatalf("session directory left behind: %v", err)
	}
	if _, err := os.Stat(outside); err == nil {
		t.Fatal("the directory was removed under a running command")
	}
}

// groupIsGone reports whether no process of the group the command printed
// ("pgid=N") is left.
func groupIsGone(t *testing.T, out string) bool {
	t.Helper()
	_, rest, _ := strings.Cut(out, "pgid=")
	id, _, _ := strings.Cut(rest, "\n")
	pgid, err := strconv.Atoi(id)
	if err != nil {
		t.Fatalf("no process group in %q", out)
	}
	return errors.Is(syscall.Kill(-pgid, 0), syscall.ESRCH)
}

// failingSender refuses output after the first chunk.
type failingSender struct{ recordingSender }

func (s *failingSender) SendStdout(ctx context.Context, b []byte) error {
	_ = s.recordingSender.SendStdout(ctx, b)
	if len(s.stdout) > 1 {
		return errors.New("nobody listens")
	}
	return nil
}

func runHostCommand(t *testing.T, ctx context.Context, send remoteResultSender, command string) {
	t.Helper()
	sb, err := newSessionSandbox(t.TempDir(), "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		executeRemoteCommand(ctx, send, "s1", command, sb, nil, t.TempDir(), nil, false, func() {})
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the command was not ended")
	}
}

func TestHostCommandIsKilledWhenItsOutputCannotBeSent(t *testing.T) {
	s := &failingSender{}
	runHostCommand(t, context.Background(), s, "echo pgid=$$; sleep 60 & while :; do echo x; done")
	waitUntil(t, func() bool { return groupIsGone(t, s.stdout[0]) })
}

func TestHostCommandTimeLimit(t *testing.T) {
	shrink(t, &agentCommandTimeout, 300*time.Millisecond)
	for name, command := range map[string]string{
		"still running":                  "echo pgid=$$; sleep 60",
		"child of an ended shell":        "echo pgid=$$; sleep 60 &",
		"background child, shell waits":  "echo pgid=$$; sleep 60 & wait",
		"a command that ignores signals": "trap '' TERM INT HUP; echo pgid=$$; sleep 60",
	} {
		t.Run(name, func(t *testing.T) {
			rec := &recordingSender{}
			runHostCommand(t, context.Background(), rec, command)
			if len(rec.errs) != 1 || !strings.Contains(rec.errs[0], "timed out after 300ms") || len(rec.exits) != 0 {
				t.Fatalf("errs = %q, exits = %v; want one timeout error", rec.errs, rec.exits)
			}
			waitUntil(t, func() bool { return groupIsGone(t, strings.Join(rec.stdout, "")) })
		})
	}
}

// A process that left the group cannot be killed with it, but must not hold
// the slot through the output it still has open.
func TestHostCommandTimeLimitWithADetachedChild(t *testing.T) {
	if _, err := exec.LookPath("setsid"); err != nil {
		t.Skip("no setsid")
	}
	shrink(t, &agentCommandTimeout, 300*time.Millisecond)
	shrink(t, &outputGrace, 200*time.Millisecond)
	rec := &recordingSender{}
	runHostCommand(t, context.Background(), rec, "setsid sh -c 'echo $$; exec sleep 8' &")
	if len(rec.errs) != 1 || !strings.Contains(rec.errs[0], "timed out") {
		t.Fatalf("errs = %q, want a timeout", rec.errs)
	}
	if pid, err := strconv.Atoi(strings.TrimSpace(strings.Join(rec.stdout, ""))); err == nil {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

// Work a command leaves behind with its output closed is not touched when
// the command ends in time.
func TestHostCommandKeepsItsBackgroundWork(t *testing.T) {
	rec := &recordingSender{}
	runHostCommand(t, context.Background(), rec, "echo pgid=$$; sleep 5 >/dev/null 2>&1 &")
	out := strings.Join(rec.stdout, "")
	if len(rec.exits) != 1 || groupIsGone(t, out) {
		t.Fatalf("exits = %v, background work gone = %v", rec.exits, groupIsGone(t, out))
	}
	_, id, _ := strings.Cut(strings.TrimSpace(out), "pgid=")
	pgid, _ := strconv.Atoi(id)
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
}

func TestCancelToolEndsTheSessionsCommands(t *testing.T) {
	srv := newDrivenStreamServer()
	startHostHandler(t, srv)
	srv.command("c1", "s1", "echo pgid=$$; sleep 60")
	srv.command("c2", "s1", "echo pgid=$$; sleep 60")
	srv.command("c3", "s2", "echo ready; sleep 1; echo untouched")
	waitUntil(t, func() bool { return srv.stdout("c1") != "" && srv.stdout("c2") != "" && srv.stdout("c3") != "" })

	srv.events <- &workerspb.RemoteExecuteSubscribeResponse{SessionId: "s1", Type: workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_CANCEL_TOOL}
	waitUntil(t, func() bool { return groupIsGone(t, srv.stdout("c1")) && groupIsGone(t, srv.stdout("c2")) })
	waitUntil(t, func() bool { return srv.ended("c3") })
	if out := srv.stdout("c3"); out != "ready\nuntouched\n" {
		t.Fatalf("another session's command was hit: %q", out)
	}
}

// The agent sees what its shell says about a command, also when that cannot be
// parsed.
func TestHostCommandSyntax(t *testing.T) {
	for command, want := range map[string]struct {
		out  string
		exit int32
	}{
		"echo hi # say hi":           {"hi", 0},
		"# nothing":                  {"", 0},
		"echo err >&2":               {"err", 0},
		"echo a; echo b >&2; exit 3": {"a\nb", 3},
		"cat <<EOF\nhi\nEOF":         {"hi", 0},
		"echo a )":                   {"syntax error", 2},
		"echo 'open":                 {"nterminated|unexpected EOF", 2},
	} {
		rec := &recordingSender{}
		runHostCommand(t, context.Background(), rec, command)
		out := strings.TrimSpace(strings.Join(rec.stdout, ""))
		ok := out == want.out
		if want.exit == 2 { // the shell's own words
			ok = regexp.MustCompile("(?i)"+want.out).MatchString(out) && !strings.HasPrefix(out, "a")
		}
		if !ok || len(rec.exits) != 1 || rec.exits[0] != want.exit {
			t.Errorf("%q: output %q, exits %v, errors %v", command, out, rec.exits, rec.errs)
		}
	}
}

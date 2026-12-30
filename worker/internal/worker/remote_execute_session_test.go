//go:build !windows

package worker

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
		id := string(rune('A' + i))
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

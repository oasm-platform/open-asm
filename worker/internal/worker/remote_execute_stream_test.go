package worker

import (
	"context"
	"net"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"

	workerspb "oasm-worker/internal/gen/workers"
	"oasm-worker/internal/grpcclient"
)

// joinedTestClient serves srv in memory and returns a client that joined it.
func joinedTestClient(t *testing.T, srv workerspb.WorkersServiceServer) *grpcclient.Client {
	t.Helper()
	lis := bufconn.Listen(1 << 20)
	g := grpc.NewServer()
	workerspb.RegisterWorkersServiceServer(g, srv)
	go func() { _ = g.Serve(lis) }()
	t.Setenv("WORKER_TOKEN_FILE", filepath.Join(t.TempDir(), ".worker-token"))
	client, err := grpcclient.NewClient("test-key", "passthrough:///bufnet", &testLogger{},
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = client.Close()
		g.Stop()
	})
	if err := client.Join(context.Background()); err != nil {
		t.Fatal(err)
	}
	return client
}

// endingStreamServer ends every subscribe at once: with err, after CONNECTED
// when connected is set.
type endingStreamServer struct {
	workerspb.UnimplementedWorkersServiceServer
	connected bool
	err       error
	attempts  atomic.Int32
}

func (s *endingStreamServer) Join(context.Context, *workerspb.JoinRequest) (*workerspb.JoinResponse, error) {
	return &workerspb.JoinResponse{WorkerId: "test-worker", WorkerToken: "tok"}, nil
}

func (s *endingStreamServer) RemoteExecuteSubscribe(_ *workerspb.RemoteExecuteSubscribeRequest, stream grpc.ServerStreamingServer[workerspb.RemoteExecuteSubscribeResponse]) error {
	s.attempts.Add(1)
	if s.connected {
		_ = stream.Send(&workerspb.RemoteExecuteSubscribeResponse{Type: workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_CONNECTED})
	}
	return s.err
}

func TestRemoteExecuteStreamBacksOffHoweverItEnds(t *testing.T) {
	for name, srv := range map[string]*endingStreamServer{
		"rejected":               {err: status.Error(codes.Unimplemented, "no such stream")},
		"closed":                 {},
		"closed after connected": {connected: true},
	} {
		t.Run(name, func(t *testing.T) {
			client := joinedTestClient(t, srv)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan struct{})
			go func() {
				defer close(done)
				startRemoteExecuteHandler(ctx, client, t.TempDir(), t.TempDir(), nil, nil, nil, nil,
					func(string, *workerspb.ToolRun, toolResultSender) {}, func(string) bool { return false })
			}()

			time.Sleep(1700 * time.Millisecond)
			if n := srv.attempts.Load(); n < 2 || n > 4 {
				t.Errorf("%d subscribes in 1.7s, want 2 to 4", n)
			}
			cancel()
			select {
			case <-done:
			case <-time.After(200 * time.Millisecond):
				t.Error("the wait for the next subscribe outlived its context")
			}
		})
	}
}

func TestStreamBackoff(t *testing.T) {
	var b streamBackoff
	within := func(got, limit time.Duration) {
		t.Helper()
		if got < limit/2 || got > limit {
			t.Fatalf("delay = %s, want between %s and %s", got, limit/2, limit)
		}
	}
	for _, want := range []time.Duration{1, 2, 4, 8, 16, 30, 30} {
		within(b.next(0), want*time.Second)
	}
	within(b.next(streamStableAfter), streamRetryBase)
	within(b.next(0), 2*streamRetryBase)
}

package grpcclient

import (
	"context"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	workers "oasm-worker/internal/gen/workers"
)

func TestJoin_StoresWorkerIDAndToken(t *testing.T) {
	// Given: a test server whose Join returns a worker ID and token
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}

	// When: Join is called
	err := srv.client.Join(context.Background())

	// Then: no error, worker ID stored, auth token set
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := srv.client.WorkerID(); got != "w-1" {
		t.Errorf("expected worker ID w-1, got %q", got)
	}
	md, err := srv.client.auth.GetRequestMetadata(context.Background())
	if err != nil {
		t.Fatalf("unexpected metadata error: %v", err)
	}
	if got := md[workerTokenHeader]; got != "tok-1" {
		t.Errorf("expected token tok-1 in metadata, got %q", got)
	}
}

func TestJoin_SendsAPIKeyAndMetadata(t *testing.T) {
	// Given: a test server that records the join request
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: the recorded request carries the api key and non-nil metadata
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	if len(srv.workersSrv.joinCalls) != 1 {
		t.Fatalf("expected 1 join call, got %d", len(srv.workersSrv.joinCalls))
	}
	call := srv.workersSrv.joinCalls[0]
	if call.apiKey != "test-api-key" {
		t.Errorf("expected api key test-api-key, got %q", call.apiKey)
	}
	if call.metadata == nil {
		t.Fatal("expected non-nil metadata")
	}
	if call.metadata.Name == nil || *call.metadata.Name == "" {
		t.Error("expected metadata name to be set")
	}
	if call.metadata.Os == nil || *call.metadata.Os == "" {
		t.Error("expected metadata os to be set")
	}
	// Default runMode is empty → UNKNOWN
	if call.mode != workers.WorkerRunMode_WORKER_RUN_MODE_UNKNOWN {
		t.Errorf("expected default mode UNKNOWN, got %v", call.mode)
	}
}

func TestJoin_SendsConfiguredName(t *testing.T) {
	// Given: client configured with an explicit worker name (WORKER_NAME)
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.client.SetName("  scanner-eu-1  ")

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: the configured name, trimmed, replaces the hostname
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	call := srv.workersSrv.joinCalls[0]
	if call.metadata == nil || call.metadata.Name == nil {
		t.Fatal("expected metadata name to be set")
	}
	if got := *call.metadata.Name; got != "scanner-eu-1" {
		t.Errorf("expected name scanner-eu-1, got %q", got)
	}
}

func TestJoin_BlankNameFallsBackToHostname(t *testing.T) {
	// Given: a blank WORKER_NAME, which must not register an empty name
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.client.SetName("   ")
	hostname, err := os.Hostname()
	if err != nil {
		t.Skipf("hostname unavailable: %v", err)
	}

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: the OS hostname is sent
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	call := srv.workersSrv.joinCalls[0]
	if call.metadata == nil || call.metadata.Name == nil {
		t.Fatal("expected metadata name to be set")
	}
	if got := *call.metadata.Name; got != hostname {
		t.Errorf("expected hostname %q, got %q", hostname, got)
	}
}

func TestJoin_SendsMode_CLI(t *testing.T) {
	// Given: client with mode set to "cli"
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.client.SetRunMode("cli")

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: mode is CLI
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	call := srv.workersSrv.joinCalls[0]
	if call.mode != workers.WorkerRunMode_WORKER_RUN_MODE_CLI {
		t.Errorf("expected mode CLI, got %v", call.mode)
	}
}

func TestJoin_SendsMode_Node(t *testing.T) {
	// Given: client with mode set to "node"
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.client.SetRunMode("node")

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: mode is NODE
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	call := srv.workersSrv.joinCalls[0]
	if call.mode != workers.WorkerRunMode_WORKER_RUN_MODE_NODE {
		t.Errorf("expected mode NODE, got %v", call.mode)
	}
}

func TestJoin_SendsMode_UnknownNonEmpty(t *testing.T) {
	// Given: client with unrecognized mode value
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.client.SetRunMode("weird-value")

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: unknown non-empty maps to UNKNOWN
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	call := srv.workersSrv.joinCalls[0]
	if call.mode != workers.WorkerRunMode_WORKER_RUN_MODE_UNKNOWN {
		t.Errorf("expected mode UNKNOWN for unrecognized value, got %v", call.mode)
	}
}

func TestJoin_SendsMode_CaseInsensitive(t *testing.T) {
	// Given: client with uppercase mode "CLI"
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.client.SetRunMode("CLI")

	// When: Join is called
	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Then: uppercase "CLI" still maps to CLI
	srv.workersSrv.mu.Lock()
	defer srv.workersSrv.mu.Unlock()
	call := srv.workersSrv.joinCalls[0]
	if call.mode != workers.WorkerRunMode_WORKER_RUN_MODE_CLI {
		t.Errorf("expected mode CLI for uppercase input, got %v", call.mode)
	}
}

func TestConnect_FailingJoin_RetriesAndEmitsFalse(t *testing.T) {
	// Given: a server whose Join always fails, and short backoff delays
	srv := newTestServer(t)
	var joinCount atomic.Int32
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		joinCount.Add(1)
		return nil, status.Error(codes.Unavailable, "server down")
	}
	srv.client.connectBaseDelay = 10 * time.Millisecond
	srv.client.connectMaxDelay = 50 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	ready := make(chan bool, 10)

	// When: Connect runs until the context expires
	go srv.client.Connect(ctx, ready)

	// Then: it emits false signals and retries Join repeatedly
	var falses int
	timeout := time.After(500 * time.Millisecond)
collect:
	for {
		select {
		case v := <-ready:
			if !v {
				falses++
			}
		case <-timeout:
			break collect
		}
	}
	if falses < 2 {
		t.Errorf("expected at least 2 false signals, got %d", falses)
	}
	if joinCount.Load() < 2 {
		t.Errorf("expected at least 2 join attempts, got %d", joinCount.Load())
	}
}

func TestConnect_SuccessfulJoin_EmitsTrue_ThenAliveDrop_Reconnects(t *testing.T) {
	// Given: a server that joins successfully and closes the alive stream after one heartbeat
	srv := newTestServer(t)
	var joinCount atomic.Int32
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		n := joinCount.Add(1)
		id := fmt.Sprintf("w-%d", n)
		return &workers.JoinResponse{WorkerId: id, WorkerToken: "tok-" + id}, nil
	}
	srv.workersSrv.aliveFn = func(req *workers.AliveRequest, srv workers.WorkersService_AliveServer) error {
		return srv.Send(&workers.AliveResponse{
			WorkerId:   "w-1",
			Alive:      true,
			LastSeenAt: time.Now().Format(time.RFC3339),
		})
	}
	srv.client.connectBaseDelay = 10 * time.Millisecond
	srv.client.connectMaxDelay = 20 * time.Millisecond
	srv.client.reconnectDelay = 5 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancel()
	ready := make(chan bool, 100)

	// When: Connect runs
	go srv.client.Connect(ctx, ready)

	// Then: it emits true, then false (alive drop), then true (re-join)
	var signals []bool
	deadline := time.After(1 * time.Second)
	for len(signals) < 3 {
		select {
		case v := <-ready:
			signals = append(signals, v)
		case <-deadline:
			goto done
		}
	}
done:
	if len(signals) < 3 {
		t.Fatalf("expected at least 3 signals (true, false, true), got %v", signals)
	}
	if signals[0] != true || signals[1] != false || signals[2] != true {
		t.Errorf("expected [true, false, true], got %v", signals)
	}
}

// receiveReady waits for one connection-state signal, failing the test on
// timeout. Returns the received value.
func receiveReady(t *testing.T, ready <-chan bool, timeout time.Duration) bool {
	t.Helper()
	select {
	case v := <-ready:
		return v
	case <-time.After(timeout):
		t.Fatal("timed out waiting for a ready signal")
		return false
	}
}

// A reconnect that happens while the ready consumer is busy must not strand the
// consumer on a stale state. The ready channel is deliberately small and the
// consumer (Start) can be busy for seconds running network setup and tool
// downloads; a plain non-blocking send keeps the OLDEST pending value and drops
// the newest. This test reproduces the exact production failure: the consumer
// reads the first `true`, then a drop+reconnect cycle happens while it is not
// reading. When it reads again it must observe the NEWEST state (`true`) — a
// stale `false` would stop the job poller and the worker would then report
// itself online forever yet never pull another job.
func TestConnect_BusyConsumer_NewestStateWins(t *testing.T) {
	// Given: a server that joins successfully; the first alive stream drops
	// immediately, the second stays up.
	srv := newTestServer(t)
	var joins atomic.Int32
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		n := joins.Add(1)
		id := fmt.Sprintf("w-%d", n)
		return &workers.JoinResponse{WorkerId: id, WorkerToken: "tok-" + id}, nil
	}
	var aliveCalls atomic.Int32
	srv.workersSrv.aliveFn = func(req *workers.AliveRequest, stream workers.WorkersService_AliveServer) error {
		if aliveCalls.Add(1) == 1 {
			_ = stream.Send(&workers.AliveResponse{WorkerId: "w-1", Alive: true, LastSeenAt: time.Now().Format(time.RFC3339)})
			return nil // alive stream ends → the client reconnects
		}
		<-stream.Context().Done()
		return stream.Context().Err()
	}
	srv.client.connectBaseDelay = 5 * time.Millisecond
	srv.client.connectMaxDelay = 20 * time.Millisecond
	srv.client.reconnectDelay = 5 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// Production buffer size — one slot, so a newer state can be queued behind
	// a stale one if the send path is naive.
	ready := make(chan bool, 1)

	go srv.client.Connect(ctx, ready)

	// Consume the first `true` so the buffer starts empty.
	if first := receiveReady(t, ready, 2*time.Second); !first {
		t.Fatal("expected first ready signal to be true")
	}

	// Simulate a busy consumer: do not read while the drop (false) and the
	// reconnect (true) happen.
	time.Sleep(200 * time.Millisecond)

	// Then: the newest state is what the consumer observes.
	if got := receiveReady(t, ready, 2*time.Second); !got {
		t.Fatal("consumer observed a stale `false`: the newer `true` was dropped, leaving the worker connected but with no job poller")
	}
}

func TestConnect_ContextCancelled_StopsLoop(t *testing.T) {
	// Given: a server that joins successfully and blocks the alive stream until cancelled
	srv := newTestServer(t)
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}
	srv.workersSrv.aliveFn = func(req *workers.AliveRequest, srv workers.WorkersService_AliveServer) error {
		<-srv.Context().Done()
		return srv.Context().Err()
	}
	srv.client.connectBaseDelay = 10 * time.Millisecond
	srv.client.reconnectDelay = 5 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan bool, 100)

	done := make(chan struct{})
	go func() {
		srv.client.Connect(ctx, ready)
		close(done)
	}()

	// When: Connect becomes ready, then the context is cancelled
	select {
	case v := <-ready:
		if !v {
			t.Fatal("expected ready=true before cancel")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Connect did not become ready")
	}
	cancel()

	// Then: Connect returns promptly
	select {
	case <-done:
		// Connect returned after cancel — good
	case <-time.After(2 * time.Second):
		t.Fatal("Connect did not return after context cancel")
	}
}

func TestConnect_HandsPreinstalledImagesToTheJoinedHandlerOnEveryJoin(t *testing.T) {
	// Given: core lists the preinstalled images on Join, and the alive stream
	// ends at once so the worker rejoins
	srv := newTestServer(t)
	images := []string{"mirror.example.com/oasm/connector-httpx:1.7.1", "mirror.example.com/oasm/connector-naabu:2.3.4"}
	srv.workersSrv.joinFn = func(ctx context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1", PreinstalledImages: images}, nil
	}
	srv.workersSrv.aliveFn = func(req *workers.AliveRequest, srv workers.WorkersService_AliveServer) error {
		return nil
	}
	srv.client.connectBaseDelay = 10 * time.Millisecond
	srv.client.reconnectDelay = 5 * time.Millisecond
	got := make(chan []string, 8)
	srv.client.SetJoinedHandler(func(imgs []string) { got <- imgs })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go srv.client.Connect(ctx, make(chan bool, 1))

	// Then: every successful join hands the list over
	for i := 0; i < 2; i++ {
		select {
		case imgs := <-got:
			if fmt.Sprint(imgs) != fmt.Sprint(images) {
				t.Fatalf("join %d: handler got %v, want %v", i+1, imgs, images)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("handler not called for join %d", i+1)
		}
	}
}

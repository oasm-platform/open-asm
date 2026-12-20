package worker

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/test/bufconn"

	workerspb "oasm-worker/internal/gen/workers"
	"oasm-worker/internal/grpcclient"
)

// streamWorkerServer plays a scripted remote-execute stream and records the
// results the worker sends back.
type streamWorkerServer struct {
	workerspb.UnimplementedWorkersServiceServer
	events []*workerspb.RemoteExecuteSubscribeResponse

	mu      sync.Mutex
	sent    bool
	results []*workerspb.RemoteExecuteResultStream
}

func (s *streamWorkerServer) Join(context.Context, *workerspb.JoinRequest) (*workerspb.JoinResponse, error) {
	return &workerspb.JoinResponse{WorkerId: "test-worker", WorkerToken: "tok"}, nil
}

func (s *streamWorkerServer) RemoteExecuteSubscribe(_ *workerspb.RemoteExecuteSubscribeRequest, stream grpc.ServerStreamingServer[workerspb.RemoteExecuteSubscribeResponse]) error {
	s.mu.Lock()
	first := !s.sent
	s.sent = true
	s.mu.Unlock()
	if first {
		for _, ev := range s.events {
			if err := stream.Send(ev); err != nil {
				return err
			}
		}
	}
	<-stream.Context().Done()
	return nil
}

func (s *streamWorkerServer) RemoteExecuteResult(_ context.Context, r *workerspb.RemoteExecuteResultStream) (*workerspb.RemoteExecuteResultAck, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.results = append(s.results, r)
	return &workerspb.RemoteExecuteResultAck{Success: true}, nil
}

func (s *streamWorkerServer) resultsFor(id string) []*workerspb.RemoteExecuteResultStream {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []*workerspb.RemoteExecuteResultStream
	for _, r := range s.results {
		if r.Id == id {
			out = append(out, r)
		}
	}
	return out
}

type fakeBrowserCaller struct {
	mu     sync.Mutex
	calls  []string
	closed []string
	// block, when set, holds every call until it is closed.
	block chan struct{}
}

func (f *fakeBrowserCaller) Call(_ context.Context, workspace, key, image string, body []byte, liveView bool) ([]byte, []byte, error) {
	f.mu.Lock()
	f.calls = append(f.calls, workspace+" "+key+" "+image+" "+string(body))
	block := f.block
	f.mu.Unlock()
	if block != nil {
		<-block
	}
	if key == "b-fail" {
		return nil, nil, errBrowserLimit
	}
	var png []byte
	if liveView {
		png = fakeLivePNG
	}
	return []byte(`{"jsonrpc":"2.0","id":1,"result":{}}`), png, nil
}

func (f *fakeBrowserCaller) Close(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = append(f.closed, key)
}

func (f *fakeBrowserCaller) callLog() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

func (f *fakeBrowserCaller) closes() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.closed)
}

func runScriptedStream(t *testing.T, events []*workerspb.RemoteExecuteSubscribeResponse, browser browserCaller, workspaceRoot string, until func(*streamWorkerServer) bool) *streamWorkerServer {
	t.Helper()
	lis := bufconn.Listen(1 << 20)
	srv := &streamWorkerServer{events: events}
	g := grpc.NewServer()
	workerspb.RegisterWorkersServiceServer(g, srv)
	go func() { _ = g.Serve(lis) }()
	t.Setenv("WORKER_TOKEN_FILE", filepath.Join(t.TempDir(), ".worker-token"))
	client, err := grpcclient.NewClient("test-key", "passthrough:///bufnet", &testLogger{},
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }))
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Join(context.Background()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		startRemoteExecuteHandler(ctx, client, workspaceRoot, t.TempDir(), nil, nil, browser, nil,
			func(string, *workerspb.ToolRun, toolResultSender) {}, func(string) bool { return false })
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !until(srv) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	_ = client.Close()
	g.Stop()
	return srv
}

func resultTypes(rs []*workerspb.RemoteExecuteResultStream) []workerspb.RemoteExecuteResultEventType {
	var out []workerspb.RemoteExecuteResultEventType
	for _, r := range rs {
		out = append(out, r.Type)
	}
	return out
}

func TestRemoteExecuteDispatchesBrowserEvents(t *testing.T) {
	const (
		call    = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CALL
		closeEv = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CLOSE
		cmd     = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_COMMAND
	)
	image := testBrowserImage
	browser := &fakeBrowserCaller{}
	root := t.TempDir()
	events := []*workerspb.RemoteExecuteSubscribeResponse{
		{Id: "c1", SessionId: "s1", Type: call, BrowserSession: "b-1", BrowserImage: &image, BrowserRequest: toolCall("browser_click"), BrowserLiveView: true, BrowserWorkspaceId: "ws-1"},
		{Id: "c2", SessionId: "s1", Type: call, BrowserSession: "b-fail", BrowserImage: &image, BrowserRequest: toolCall("browser_click")},
		{Id: "c3", SessionId: "s1", Type: call, BrowserSession: "", BrowserRequest: toolCall("browser_click")},
		{Id: "c4", SessionId: "s-browser-line", Type: cmd, Command: "browser open https://example.com"},
		{Id: "c5", SessionId: "s1", Type: closeEv, BrowserSession: "b-1"},
	}
	srv := runScriptedStream(t, events, browser, root, func(s *streamWorkerServer) bool {
		return len(s.resultsFor("c1")) == 3 && len(s.resultsFor("c2")) == 1 && len(s.resultsFor("c3")) == 1 &&
			len(s.resultsFor("c4")) == 1 && len(browser.closes()) == 1
	})

	stdout := workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_STDOUT
	if got := srv.resultsFor("c1"); !slices.Equal(resultTypes(got), []workerspb.RemoteExecuteResultEventType{stdout, workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_IMAGE, workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_EXIT}) ||
		string(got[1].Data) != string(fakeLivePNG) || got[2].ExitCode != 0 || got[0].SessionId != "s1" {
		t.Fatalf("c1 results = %v", got)
	}
	if got := srv.resultsFor("c2"); len(got) != 1 || got[0].Type != workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR || string(got[0].Data) != errBrowserLimit.Error() {
		t.Fatalf("c2 results = %v", got)
	}
	if got := srv.resultsFor("c3"); len(got) != 1 || got[0].Type != workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR {
		t.Fatalf("c3 results = %v", got)
	}
	if got := srv.resultsFor("c4"); len(got) != 1 || string(got[0].Data) != browserLineRefusal {
		t.Fatalf("browser line results = %v", got)
	}
	if _, err := os.Stat(filepath.Join(root, "s-browser-line")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused browser line created a session dir: %v", err)
	}
	if got := browser.closes(); !slices.Equal(got, []string{"b-1"}) {
		t.Fatalf("closed %v, want b-1", got)
	}
	if got := browser.callLog(); !slices.Contains(got, "ws-1 b-1 "+image+" "+string(toolCall("browser_click"))) {
		t.Fatalf("calls %q: want b-1 called with workspace ws-1", got)
	}
}

// Browser calls queue on their own slots: a full set of them must not take
// the slots shell commands run on.
func TestBrowserCallsDoNotTakeCommandSlots(t *testing.T) {
	const (
		call = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CALL
		cmd  = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_COMMAND
	)
	image := testBrowserImage
	browser := &fakeBrowserCaller{block: make(chan struct{})}
	t.Cleanup(func() { close(browser.block) })
	var events []*workerspb.RemoteExecuteSubscribeResponse
	for i := range browserCallSlots + 1 {
		events = append(events, &workerspb.RemoteExecuteSubscribeResponse{
			Id: fmt.Sprintf("b%d", i), SessionId: fmt.Sprintf("bs%d", i), Type: call,
			BrowserSession: fmt.Sprintf("b-%d", i), BrowserImage: &image, BrowserRequest: toolCall("browser_wait_for"),
		})
	}
	events = append(events, &workerspb.RemoteExecuteSubscribeResponse{Id: "c1", SessionId: "s1", Type: cmd, Command: "echo slot-free"})
	overflow := fmt.Sprintf("b%d", browserCallSlots)
	srv := runScriptedStream(t, events, browser, t.TempDir(), func(s *streamWorkerServer) bool {
		got := s.resultsFor("c1")
		return len(s.resultsFor(overflow)) == 1 && len(got) > 0 &&
			got[len(got)-1].Type == workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_EXIT
	})

	if got := srv.resultsFor(overflow); len(got) != 1 || got[0].Type != workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR || string(got[0].Data) != "server busy" {
		t.Fatalf("browser call over its slots: results = %v, want one ERROR \"server busy\"", got)
	}
	got := srv.resultsFor("c1")
	if len(got) == 0 || got[len(got)-1].Type != workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_EXIT {
		t.Fatalf("shell command with every browser slot taken: results = %v, want it to run to EXIT", got)
	}
	if n := len(browser.callLog()); n != browserCallSlots {
		t.Fatalf("%d browser calls running, want %d", n, browserCallSlots)
	}
}

// A worker without the browser answers a call with an error, never silence.
func TestRemoteExecuteRefusesBrowserCallWithoutBrowser(t *testing.T) {
	image := testBrowserImage
	events := []*workerspb.RemoteExecuteSubscribeResponse{{
		Id: "c1", SessionId: "s1", Type: workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CALL,
		BrowserSession: "b-1", BrowserImage: &image, BrowserRequest: toolCall("browser_click"),
	}}
	srv := runScriptedStream(t, events, nil, t.TempDir(), func(s *streamWorkerServer) bool { return len(s.resultsFor("c1")) == 1 })
	if got := srv.resultsFor("c1"); len(got) != 1 || got[0].Type != workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR {
		t.Fatalf("results = %v", got)
	}
}

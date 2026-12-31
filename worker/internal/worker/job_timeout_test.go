package worker

import (
	"context"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	"oasm-worker/internal/runtime"
)

// connectorRuntime starts a stand-in connector with every container: it
// registers with the worker's gateway, reports one finding per execution and
// then, on the second, hangs until the container is stopped.
type connectorRuntime struct {
	*runtime.FakeRuntime
	t    *testing.T
	addr string
	stop chan struct{}
}

func (r *connectorRuntime) Create(ctx context.Context, spec runtime.JobSpec, opts runtime.RuntimeOpts) (runtime.Handle, error) {
	h, err := r.FakeRuntime.Create(ctx, spec, opts)
	go r.connector(spec)
	return h, err
}

func (r *connectorRuntime) Cleanup(ctx context.Context, h runtime.Handle) error {
	select {
	case <-r.stop:
	default:
		close(r.stop)
	}
	return r.FakeRuntime.Cleanup(ctx, h)
}

func (r *connectorRuntime) connector(spec runtime.JobSpec) {
	conn, err := grpc.NewClient(r.addr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		r.t.Errorf("dial: %v", err)
		return
	}
	go func() { <-r.stop; _ = conn.Close() }()
	stream, err := connectorpb.NewConnectorServiceClient(conn).Connect(context.Background())
	if err != nil {
		r.t.Errorf("connect: %v", err)
		return
	}
	_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Register{
		Register: &connectorpb.Register{ExecutionId: spec.ExecID, Token: spec.ConnectorToken},
	}})
	for run := 1; ; {
		msg, err := stream.Recv()
		if err != nil {
			return
		}
		ex := msg.GetExecute()
		if ex == nil {
			continue
		}
		_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Result{
			Result: &connectorpb.Result{ExecutionId: ex.ExecutionId, Findings: []*connectorpb.Finding{{Name: "found by " + ex.JobId}}},
		}})
		if run == 1 {
			_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Done{
				Done: &connectorpb.Done{ExecutionId: ex.ExecutionId},
			}})
		}
		run++
	}
}

// A job stopped at its time limit reports what it found and why it stopped,
// also when it runs in a container an earlier job started.
func TestJobStoppedAtItsTimeLimitReportsAPartialResult(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	server, err := connector.NewServer("127.0.0.1:0", proxy, "")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan struct{})
	go func() { defer close(served); _ = server.Serve(ctx) }()

	rt := &connectorRuntime{FakeRuntime: fakeRT, t: t, addr: server.Addr().String(), stop: make(chan struct{})}
	mgr := execution.NewManager(rt, 0)
	mgr.SetPool(execution.NewPoolManager(time.Minute, 1, 1))
	mgr.SetStreamBinder(proxy)
	mgr.SetEvictor(proxy)
	server.SetPoolNotifier(mgr)
	server.SetTokenLookup(mgr)
	wireTimeouts(mgr, proxy)
	t.Cleanup(func() { mgr.Shutdown(ctx); cancel(); <-served })

	runJob := func(jobID string, limit time.Duration) {
		t.Helper()
		execID, err := mgr.SubmitWithTimeout(ctx, execution.JobSpec{Tool: "nuclei", Image: "nuclei:1", JobID: jobID}, limit)
		if err != nil {
			t.Fatal(err)
		}
		bridgeMu.Lock()
		bridge[execID] = &bridgeEntry{jobID: jobID, category: "vulnerabilities", release: func() {}}
		bridgeMu.Unlock()
		resultCh := make(chan connector.ResultMsg, 4)
		proxy.Register(execID, resultCh)
		if err := proxy.SendExecute(execID, &connectorpb.ExecuteJob{ExecutionId: execID, JobId: jobID}); err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			handleConnectorResult(ctx, execID, client, make(chan TuiEvent, 256), proxy, resultCh, time.Now(), time.Minute, mgr, nil)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s never ended", jobID)
		}
	}
	runJob("job-warm", 0)
	runJob("job-limit", 300*time.Millisecond)

	results := jobsSrv.getResults()
	if len(results) != 2 || fakeRT.CreateCount != 1 {
		t.Fatalf("%d results from %d containers, want 2 from 1", len(results), fakeRT.CreateCount)
	}
	if results[0].partialReason != "" {
		t.Fatalf("a finished job is reported as partial: %q", results[0].partialReason)
	}
	got := results[1]
	if got.isError || len(got.vulns) != 1 || !strings.Contains(got.partialReason, "time limit of 300ms") {
		t.Fatalf("got error=%t findings=%d reason=%q, want the finding and the time limit", got.isError, len(got.vulns), got.partialReason)
	}
}

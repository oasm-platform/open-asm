package worker

import (
	"context"
	"os"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"oasm-worker/internal/connector"
	connectorpb "oasm-worker/internal/gen/connector"
	"oasm-worker/internal/grpcclient"
)

// Set once: drains that outlive their test still read these.
func TestMain(m *testing.M) {
	resultRetryBase, resultRetryMax = 5*time.Millisecond, 20*time.Millisecond
	resultRetryBudget, resultShutdownGrace = 300*time.Millisecond, 300*time.Millisecond
	os.Exit(m.Run())
}

// finishedJob runs the drain of a job whose connector reported one finding and
// finished. It returns the job's completion event and the drain's end; released
// closes when the job gives its slot back.
func finishedJob(t *testing.T, ctx context.Context, refuse func(n int) error) (srv *testJobsServer, completed <-chan TuiEvent, released <-chan struct{}) {
	t.Helper()
	resetWorkerGlobals()
	client, srv, _ := newWorkerTestSetup(t)
	srv.refuseCalls(refuse)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 256)

	const execID = "exec-deliver"
	slot := make(chan struct{})
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-deliver", category: "vulnerabilities", release: func() { close(slot) }}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)
	proxy.ForwardResult(execID, nil, []*connectorpb.Finding{{Name: "CVE-2024-0001"}})
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	done := make(chan TuiEvent, 1)
	go func() {
		handleConnectorResult(ctx, execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(events)
		for e := range events {
			if e.Type == EventJobCompleted {
				done <- e
			}
		}
	}()
	return srv, done, slot
}

func waitCompleted(t *testing.T, completed <-chan TuiEvent) TuiEvent {
	t.Helper()
	select {
	case e := <-completed:
		return e
	case <-time.After(5 * time.Second):
		t.Fatal("the job never completed")
		return TuiEvent{}
	}
}

// A result core cannot take right now is kept, with the job's slot, until core
// takes it: once and whole.
func TestResultIsSentAgainUntilCoreHasIt(t *testing.T) {
	var released <-chan struct{}
	ready := make(chan struct{})
	srv, completed, slot := finishedJob(t, context.Background(), func(n int) error {
		<-ready
		select {
		case <-released:
			t.Error("the slot was released before core had the result")
		default:
		}
		switch n {
		case 1:
			return status.Error(codes.Unavailable, "core is restarting")
		case 2:
			return status.Error(codes.Unknown, "storage is down")
		case 3:
			return status.Error(codes.Unauthenticated, "token rotated")
		}
		return nil
	})
	released = slot
	close(ready)

	if e := waitCompleted(t, completed); !e.Success {
		t.Fatalf("job reported as failed: %+v", e)
	}
	<-released
	results := srv.getResults()
	if len(results) != 1 || results[0].isError || len(results[0].vulns) != 1 {
		t.Fatalf("core got %+v, want the finding exactly once", results)
	}
}

// Core refuses the result, not the job: it must still learn that the job failed,
// or the job stays in progress for as long as the worker is connected.
func TestResultCoreRefusesForGoodFailsTheJob(t *testing.T) {
	srv, completed, _ := finishedJob(t, context.Background(), func(n int) error {
		if n == 1 {
			return status.Error(codes.ResourceExhausted, "larger than max")
		}
		return nil
	})
	if e := waitCompleted(t, completed); e.Success || e.ErrorMsg == "" {
		t.Fatalf("a result core refused must not count as a success: %+v", e)
	}
	if r := srv.getResults(); srv.callCount() != 2 || len(r) != 1 || !r[0].isError {
		t.Fatalf("%d calls, core got %+v, want the result once and then a failure", srv.callCount(), r)
	}
}

func TestResultRetriesAreBoundedWhileCoreFails(t *testing.T) {
	_, completed, _ := finishedJob(t, context.Background(), func(int) error {
		return status.Error(codes.Internal, "always")
	})
	if e := waitCompleted(t, completed); e.Success {
		t.Fatalf("got success: %+v", e)
	}
}

// Stopping the worker cancels the session: the result still gets a short time.
func TestResultDeliveryOutlivesTheSessionBriefly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	srv, completed, _ := finishedJob(t, ctx, func(n int) error {
		if n < 3 {
			return status.Error(codes.Unavailable, "")
		}
		return nil
	})
	if e := waitCompleted(t, completed); !e.Success || len(srv.getResults()) != 1 {
		t.Fatalf("event %+v, results %+v", e, srv.getResults())
	}

	_, completed, _ = finishedJob(t, ctx, func(int) error { return status.Error(codes.Unavailable, "") })
	if e := waitCompleted(t, completed); e.Success {
		t.Fatalf("got success: %+v", e)
	}
}

// Tool output is bytes: gRPC refuses a string that is not UTF-8, and the job
// would stay in progress without its error.
func TestResultWithInvalidUTF8IsSent(t *testing.T) {
	resetWorkerGlobals()
	client, srv, _ := newWorkerTestSetup(t)
	for _, category := range []string{"vulnerabilities", "subdomains", "custom"} {
		submitCategoryError(context.Background(), client, make(chan TuiEvent, 16), grpcclient.JobRef{ID: category}, category, "server: caf\xe9")
	}
	results := srv.getResults()
	if len(results) != 3 {
		t.Fatalf("core got %d of 3 errors", len(results))
	}
	for _, r := range results {
		if r.raw != "server: caf\uFFFD" {
			t.Errorf("%s: raw = %q", r.jobID, r.raw)
		}
	}
}

// The time core was unreachable does not use up the time it may answer with
// errors, however the outage shows.
func TestResultOutlivesAnOutageAndAnErrorAfterIt(t *testing.T) {
	for _, outage := range []codes.Code{codes.Unavailable, codes.DeadlineExceeded} {
		t.Run(outage.String(), func(t *testing.T) {
			start := time.Now()
			var failed atomic.Bool
			_, completed, _ := finishedJob(t, context.Background(), func(int) error {
				if time.Since(start) < 2*resultRetryBudget {
					return status.Error(outage, "core is down")
				}
				if !failed.Swap(true) {
					return status.Error(codes.Unknown, "redis is loading")
				}
				return nil
			})
			if e := waitCompleted(t, completed); !e.Success {
				t.Errorf("the finished scan is lost: %s", e.ErrorMsg)
			}
		})
	}
}

// A large result on a slow link needs longer than the first attempt allows:
// cutting every attempt at the same time would never get it to core.
func TestResultAttemptsGetLongerOnASlowLink(t *testing.T) {
	var allowed []time.Duration
	err := deliverResult(context.Background(), NewTuiLogger(make(chan TuiEvent, 16), "test"), "job", func(ctx context.Context) error {
		deadline, _ := ctx.Deadline()
		allowed = append(allowed, time.Until(deadline).Round(time.Minute))
		switch len(allowed) {
		case 1, 2, 4, 5, 6, 7:
			return status.Error(codes.DeadlineExceeded, "")
		case 3:
			return status.Error(codes.Unavailable, "")
		}
		return nil
	})
	want := []time.Duration{2, 4, 8, 8, 16, 30, 30, 30}
	for i := range want {
		want[i] *= time.Minute
	}
	if err != nil || !slices.Equal(allowed, want) {
		t.Fatalf("err = %v, attempts were allowed %v, want %v", err, allowed, want)
	}
}

// gRPC reads the 404 of a reverse proxy without a core behind it as Unimplemented.
func TestResultOutlivesAProxyWithoutACore(t *testing.T) {
	srv, completed, _ := finishedJob(t, context.Background(), func(n int) error {
		if n < 3 {
			return status.Error(codes.Unimplemented, "unexpected HTTP status code received from server: 404 (Not Found)")
		}
		return nil
	})
	if e := waitCompleted(t, completed); !e.Success || len(srv.getResults()) != 1 {
		t.Fatalf("event %+v, results %+v", e, srv.getResults())
	}
}

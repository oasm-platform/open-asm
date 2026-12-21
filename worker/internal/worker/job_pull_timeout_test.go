package worker

import (
	"context"
	"strings"
	"testing"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// A first-time image pull (here a Create that takes three connect timeouts)
// must not count against the connector connect timeout (#985): the timer only
// starts once the container exists, so a connector that registers right after
// its slow pull completes the job.
func TestProcessConnectorJob_ImagePullDoesNotCountAgainstConnectTimeout(t *testing.T) {
	resetWorkerGlobals()
	oldBackoff := swapImageBackoff(execution.NewImageBackoff())
	t.Cleanup(func() { imageBackoff = oldBackoff })
	oldTimeout := connectorConnectTimeout
	connectorConnectTimeout = 100 * time.Millisecond
	t.Cleanup(func() { connectorConnectTimeout = oldTimeout })

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	fakeRT.CreateDelay = 3 * connectorConnectTimeout
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	job := &pb.Job{Id: "job-slow-pull", Tool: "httpx", Image: "ghcr.io/oasm-platform/connector-httpx:1.7.1"}

	released := make(chan struct{})
	go processConnectorJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy,
		func() { close(released) }, time.Now(), "custom_category")

	// The connector registers as soon as its container exists.
	var execID string
	deadline := time.Now().Add(5 * time.Second)
	for execID == "" {
		if time.Now().After(deadline) {
			t.Fatal("the job never submitted its container")
		}
		time.Sleep(5 * time.Millisecond)
		execID, _ = findExecutionByJob(job.Id)
	}
	if err := proxy.RegisterConnector(execID, &captureStream{}); err != nil {
		t.Fatalf("RegisterConnector: %v", err)
	}
	proxy.ForwardResult(execID, []byte(`{"ok":true}`), nil)
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-released:
	case <-time.After(5 * time.Second):
		t.Fatal("the job never finished")
	}
	results := jobsSrv.getResults()
	for _, r := range results {
		if r.isError {
			t.Fatalf("the job failed after a slow pull: %q", r.raw)
		}
	}
	if len(results) != 1 || !strings.Contains(results[0].raw, `"ok":true`) {
		t.Fatalf("results = %+v, want the connector's one result", results)
	}
}

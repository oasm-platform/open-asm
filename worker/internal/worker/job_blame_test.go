package worker

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"oasm-worker/internal/config"
	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/runtime"
)

// drainWithLimit runs one job that has a time limit; its health checks take
// inspectDelay and its clean Done comes at sendDoneAt (0 = never).
func drainWithLimit(t *testing.T, limit time.Duration, inspectDelay time.Duration, sendDoneAt time.Duration) capturedResult {
	t.Helper()
	resetWorkerGlobals()
	defer func(d time.Duration) { healthPollInterval = d }(healthPollInterval)
	healthPollInterval = 50 * time.Millisecond
	client, srv, rt := newWorkerTestSetup(t)
	rt.SetInspectFn(func() runtime.InspectResult {
		time.Sleep(inspectDelay)
		return runtime.InspectResult{Running: true}
	})
	proxy := connector.NewProxy()
	mgr := execution.NewManager(rt, 0)
	mgr.SetPool(execution.NewPoolManager(time.Minute, 1, 1))
	mgr.SetStreamBinder(proxy)
	mgr.SetEvictor(proxy)
	wireTimeouts(mgr, proxy)
	execID, err := mgr.SubmitWithTimeout(context.Background(), execution.JobSpec{Tool: "nuclei", Image: "nuclei:1", JobID: "j"}, limit)
	if err != nil {
		t.Fatal(err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "j", category: "vulnerabilities", image: "nuclei:1", release: func() {}}
	bridgeMu.Unlock()
	ch := make(chan connector.ResultMsg, 16)
	proxy.Register(execID, ch)
	if sendDoneAt > 0 {
		time.AfterFunc(sendDoneAt, func() { // what server.go does on Done
			proxy.MarkDone(execID)
			proxy.OnConnectorDown(execID)
			mgr.ReleaseToIdle(execID)
		})
	}
	handleConnectorResult(context.Background(), execID, client, make(chan TuiEvent, 256), proxy, ch, time.Now(), time.Minute, mgr, nil)
	return srv.getResults()[0]
}

func TestDoneBeforeTheTimeLimitWins(t *testing.T) {
	// Done at 100ms, limit at 300ms, one health check takes 500ms.
	r := drainWithLimit(t, 300*time.Millisecond, 500*time.Millisecond, 100*time.Millisecond)
	if r.isError {
		t.Error("a scan that sent a clean Done before its limit is reported as failed")
	}
}

func TestTimeLimitDoesNotBackOffTheImage(t *testing.T) {
	drainWithLimit(t, 200*time.Millisecond, 0, 0)
	ok, _ := imageBackoff.Allow("nuclei:1")
	if !ok {
		t.Error("a clean target hitting the time limit backs off the image for every job")
	}
}

// Docker restarts while one job runs and others wait for its slot: those never
// started, so they must not fail, nor may the image be blamed.
func TestQueuedJobsOutliveADockerRestart(t *testing.T) {
	core := &startCore{}
	running := make(chan string, 8)
	block := make(chan struct{})
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		running <- job.JobId
		select {
		case <-block:
			instantScan(s, job)
		case <-s.Context().Done():
		}
	})}
	startWorker(t, core, engine, nil)
	core.mu.Lock()
	for i := range 4 {
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("j%d", i), Tool: "n", Image: "ghcr.io/open-asm/n:1", Category: "vulnerabilities"})
	}
	core.mu.Unlock()
	first := <-running
	time.Sleep(500 * time.Millisecond) // the other three wait for the slot
	engine.setDown(true)
	for _, c := range engine.list() {
		c.kill()
	}
	time.Sleep(4 * time.Second)
	engine.setDown(false)
	close(block)
	waitFor(t, 60*time.Second, func() bool { return len(core.getResults()) >= 4 })
	for _, r := range core.getResults() {
		if r.isError && r.jobID != first {
			t.Errorf("%s never ran and is reported as failed", r.jobID)
		}
	}
}

// Docker restarts under jobs that queued longer than one wait budget.
func TestLongQueuedJobsOutliveADockerRestart(t *testing.T) {
	defer func(d time.Duration) { poolWaitBudget = d }(poolWaitBudget)
	poolWaitBudget = 5 * time.Second
	core := &startCore{}
	started := make(chan string, 8)
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		started <- job.JobId
		select {
		case <-time.After(2 * time.Second):
			instantScan(s, job)
		case <-s.Context().Done():
		}
	})}
	for i := range 6 {
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("j%d", i), Tool: "n", Image: "ghcr.io/open-asm/n:1", Category: "vulnerabilities"})
	}
	startWorker(t, core, engine, func(c *config.Config) { c.MaxConcurrency = 6 })
	var hit string // the job the restart kills: the fourth, 6 s in
	for range 4 {
		hit = <-started
	}
	engine.setDown(true)
	for _, c := range engine.list() {
		c.kill()
	}
	time.Sleep(3 * time.Second)
	engine.setDown(false)
	waitFor(t, 60*time.Second, func() bool { return len(core.getResults()) >= 6 })
	for _, r := range core.getResults() {
		if r.isError && r.jobID != hit {
			t.Errorf("%s never ran and is reported as failed: %s", r.jobID, r.raw)
		}
	}
}

// Behind docker.socket a restart only cuts the requests in flight; later ones
// wait and are answered, so the engine never looks down.
func TestRequestCutByADockerRestartIsSentAgain(t *testing.T) {
	core := &startCore{queue: []*pb.Job{{Id: "j", Tool: "n", Image: "ghcr.io/open-asm/cut:1", Category: "vulnerabilities"}}}
	var cut atomic.Bool
	engine := &startEngine{connector: fakeConnector(instantScan)}
	engine.before = func(r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/containers/create") && cut.CompareAndSwap(false, true) {
			panic(http.ErrAbortHandler)
		}
	}
	startWorker(t, core, engine, nil)
	waitFor(t, 30*time.Second, func() bool { return len(core.getResults()) == 1 })
	if r := core.getResults()[0]; !cut.Load() || r.isError {
		t.Errorf("cut=%v, reported as failed=%v: %s", cut.Load(), r.isError, r.raw)
	}
}

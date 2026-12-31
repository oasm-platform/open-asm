package worker

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/runtime"
)

func resetWorkerGlobals() {
	bridgeMu.Lock()
	bridge = make(map[string]*bridgeEntry)
	starting = make(map[string][]*jobStart)
	earlyCancels = make(map[string]earlyCancel)
	bridgeMu.Unlock()
	activeJobsMu.Lock()
	activeJobs = make(map[string]struct{})
	activeJobsMu.Unlock()
	// An earlier run of a test leaves its image backing off, for longer on
	// every -count iteration.
	imageBackoff = execution.NewImageBackoff()
}

func findExecutionByJob(jobID string) (string, bool) {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	for execID, entry := range bridge {
		if entry != nil && entry.jobID == jobID {
			return execID, true
		}
	}
	return "", false
}

// swapImageBackoff replaces the package-level backoff for the duration of the
// test and returns the previous instance for defer-restore.
func swapImageBackoff(b *execution.ImageBackoff) *execution.ImageBackoff {
	old := imageBackoff
	imageBackoff = b
	return old
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition not met within timeout")
}

// TestHandleConnectorResultEarlyExitFailsWithTailAndBackoff: a container that
// crashes (exit != 0) while the job is still draining must be treated as a
// startup failure: container cancelled on a detached context, error submitted
// to Core with the tail of container logs attached, and the image recorded as
// failed so subsequent jobs back off.
func TestHandleConnectorResultEarlyExitFailsWithTailAndBackoff(t *testing.T) {
	resetWorkerGlobals()
	oldInterval := healthPollInterval
	healthPollInterval = 10 * time.Millisecond
	defer func() { healthPollInterval = oldInterval }()

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	rt := &ctxRecordingRuntime{FakeRuntime: fakeRT}
	mgr := execution.NewManager(rt, 0)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 256)

	image := "ghcr.io/open-asm/nuclei:1.0"
	backoff := execution.NewImageBackoff()
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	// Runtime starts healthy, then the container crashes.
	var crashed atomic.Bool
	rt.SetInspectFn(func() runtime.InspectResult {
		if crashed.Load() {
			return runtime.InspectResult{Running: false, ExitCode: 1}
		}
		return runtime.InspectResult{Running: true, Health: "healthy"}
	})
	rt.SetLogLines([][]byte{[]byte("nuclei: scanning target\n"), []byte("nuclei: BOOM fatal error\n")})

	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nuclei", Image: image})
	if err != nil {
		t.Fatalf("mgr.Submit: %v", err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-he-1", category: "subdomains", release: func() {}, image: image}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)
	tail := &tailBuffer{}

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, mgr, tail)
		close(done)
	}()

	// Let the health poll observe a healthy container several times, then crash it.
	waitFor(t, 3*time.Second, func() bool { return rt.InspectCallCount() >= 2 })
	crashed.Store(true)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for early-exit failure handling")
	}

	// Container must be gone from the Manager.
	if got := mgr.ActiveCount(); got != 0 {
		t.Fatalf("expected execution removed after early exit, ActiveCount=%d", got)
	}

	// Cancel/Cleanup must have run on a detached context (see job_cleanup_test.go).
	cancelCtxs, cleanupCtxs := rt.snapshot()
	assertDetachedContexts(t, "cancel", cancelCtxs)
	assertDetachedContexts(t, "cleanup", cleanupCtxs)

	// The image must now be backing off.
	if ok, _ := backoff.Allow(image); ok {
		t.Fatal("expected image backing off after early-exit failure")
	}

	// Core must receive an error carrying the container log tail.
	results := jobsSrv.getResults()
	if len(results) == 0 {
		t.Fatal("expected an error submission to Core")
	}
	last := results[len(results)-1]
	if !last.isError {
		t.Fatal("expected the terminal submission to be an error")
	}
	if !strings.Contains(last.raw, "nuclei: BOOM fatal error") {
		t.Fatalf("error payload must include container log tail, got %q", last.raw)
	}
	if n := strings.Count(last.raw, "--- container logs"); n != 1 {
		t.Fatalf("error payload has %d log blocks, want 1: %q", n, last.raw)
	}
}

// TestHandleConnectorResultTimeoutBacksOff tests the connect-timeout path also
// records a failure against the image (subsequent jobs must back off).
func TestHandleConnectorResultTimeoutBacksOff(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	fakeRT.SetLogLines([][]byte{[]byte("cannot reach the worker\n")})
	events := make(chan TuiEvent, 64)
	proxy := connector.NewProxy()

	image := "ghcr.io/open-asm/nuclei:1.0"
	backoff := execution.NewImageBackoff()
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	mgr := execution.NewManager(fakeRT, 0)
	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nuclei", Image: image})
	if err != nil {
		t.Fatalf("mgr.Submit: %v", err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-tmo-1", category: "subdomains", release: func() {}, image: image}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)
	tail := &tailBuffer{}

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), 200*time.Millisecond, mgr, tail)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for connect-timeout handling")
	}

	if ok, _ := backoff.Allow(image); ok {
		t.Fatal("expected image backing off after connect timeout")
	}
	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("got %d submissions, want 1", len(results))
	}
	if n := strings.Count(results[0].raw, "--- container logs"); n != 1 {
		t.Fatalf("error payload has %d log blocks, want 1: %q", n, results[0].raw)
	}
}

// TestHandleConnectorResultDoneResetsBackoff tests a successful connector job
// (Done, no error) clears the image's failure history.
func TestHandleConnectorResultDoneResetsBackoff(t *testing.T) {
	resetWorkerGlobals()

	client, _, _ := newWorkerTestSetup(t)
	events := make(chan TuiEvent, 64)
	proxy := connector.NewProxy()

	image := "ghcr.io/open-asm/nuclei:1.0"
	backoff := execution.NewImageBackoff()
	backoff.RecordFailure(image)
	backoff.RecordFailure(image)
	if ok, _ := backoff.Allow(image); ok {
		t.Fatal("precondition: expected image backing off before the success run")
	}
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	execID := "exec-reset-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-reset-1", category: "subdomains", release: func() {}, image: image}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.ForwardResult(execID, []byte(`{"host":"example.com"}`), nil)
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	if ok, _ := backoff.Allow(image); !ok {
		t.Fatal("expected image backoff reset after a successful job")
	}
}

// TestHandleConnectorResultConnectorErrorDoesNotBackOffImage: a connector that
// starts, runs and sends Done with an error (e.g. wpscan "scan aborted — target
// not WordPress") proves the IMAGE is healthy. The failure belongs to the scan
// target, not the image, so the image must NOT be backed off; only a missing
// Done (crash/timeout/disconnect) indicts the image.
func TestHandleConnectorResultConnectorErrorDoesNotBackOffImage(t *testing.T) {
	resetWorkerGlobals()

	client, _, _ := newWorkerTestSetup(t)
	events := make(chan TuiEvent, 64)
	proxy := connector.NewProxy()

	image := "ghcr.io/oasm-platform/connector-wpscan:3.8.25"
	backoff := execution.NewImageBackoff()
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	execID := "exec-cerr-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-cerr-1", category: "vulnerabilities", release: func() {}, image: image}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	// Connector completed and reported a scan-level error via Done.
	proxy.SetError(execID, "wpscan: scan aborted: The url supplied seems to be down")
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	if ok, retryIn := backoff.Allow(image); !ok {
		t.Fatalf("connector-level error must not back off the image, retryIn=%s", retryIn)
	}
}

// TestHandleConnectorResultForwardsLogsToTail tests container logs are streamed
// into the tail buffer and surfaced on the worker log while the job runs.
func TestHandleConnectorResultForwardsLogsToTail(t *testing.T) {
	resetWorkerGlobals()
	oldInterval := healthPollInterval
	healthPollInterval = 10 * time.Millisecond
	defer func() { healthPollInterval = oldInterval }()

	client, _, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 256)

	fakeRT.SetLogLines([][]byte{[]byte("nuclei: scan started\n"), []byte("nuclei: probe 443 open\n")})
	// The container stays up while the drain runs; the health monitor must not
	// treat it as a startup failure.
	fakeRT.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Running: true} })

	// Logs is keyed on a Manager execution, so the exec must exist in Manager.
	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0"})
	if err != nil {
		t.Fatalf("mgr.Submit: %v", err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-logs-1", category: "subdomains", release: func() {}, image: "ghcr.io/open-asm/nuclei:1.0"}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)
	tail := &tailBuffer{}

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, mgr, tail)
		close(done)
	}()

	// Log lines must surface while the drain is still running. Watch the worker
	// log, not tail: the handler goroutine owns tail until done is closed.
	deadline := time.After(3 * time.Second)
	for surfaced := false; !surfaced; {
		select {
		case ev := <-events:
			surfaced = strings.Contains(ev.Message, "container: nuclei: scan started")
		case <-deadline:
			t.Fatal("container log line was never surfaced while the job ran")
		}
	}

	proxy.ForwardResult(execID, []byte(`{"host":"example.com"}`), nil)
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	if s := tail.String(); !strings.Contains(s, "scan started") || !strings.Contains(s, "probe 443 open") {
		t.Fatalf("expected both log lines in tail, got %q", s)
	}
}

// TestProcessConnectorJobWaitsOutBackoffThenRuns: when the image is backing
// off, a new job for the same image must NOT be reported to Core as a failure
// (that surfaced a spurious "image backing off" error in the UI on every retry
// and burned the job's retry budget). The worker waits out the window and then
// runs the job normally, so the UI only sees the real scan outcome.
func TestProcessConnectorJobWaitsOutBackoffThenRuns(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	image := "ghcr.io/open-asm/nuclei:1.0"
	// Short schedule so the wait is observable without stalling the test.
	backoff := execution.NewImageBackoffWithSchedule(20*time.Millisecond, 40*time.Millisecond)
	backoff.RecordFailure(image, "container exited early with code 137")
	if ok, _ := backoff.Allow(image); ok {
		t.Fatal("precondition: expected image backing off")
	}
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-wait-1", Tool: "nuclei", Image: image}, nil
	}

	releaseCh := make(chan struct{}, 1)
	releaseSem := func() { releaseCh <- struct{}{} }
	// End the async drain before the deferred restore above: the drain reads
	// imageBackoff when it finishes, and a later test swaps it (data race).
	defer func() {
		execID, ok := findExecutionByJob("job-wait-1")
		if !ok {
			t.Error("no running execution for job-wait-1 to tear down")
			return
		}
		proxy.OnConnectorDown(execID)
		select {
		case <-releaseCh:
		case <-time.After(5 * time.Second):
			t.Error("async drain did not finish")
		}
	}()

	start := time.Now()
	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, events, mgr, proxy, releaseSem)

	if !hadJob {
		t.Fatal("expected hadJob=true")
	}
	if !usedAsync {
		t.Fatal("expected usedAsync=true: the job must run once the window expires")
	}
	if fakeRT.CreateCount != 1 {
		t.Fatalf("expected exactly 1 Create after the backoff window, got %d", fakeRT.CreateCount)
	}
	if waited := time.Since(start); waited < 20*time.Millisecond {
		t.Fatalf("expected the worker to wait out the backoff window, returned after %s", waited)
	}

	// A backoff deferral is not a job failure: nothing may reach Core.
	if results := jobsSrv.getResults(); len(results) != 0 {
		t.Fatalf("expected no submission to Core while backing off, got %d", len(results))
	}
}

// TestProcessConnectorJobGivesUpAfterBackoffBudget: a permanently broken image
// must not hold the worker's concurrency slot forever. Once the wait budget is
// exhausted the job fails once (so an operator sees it) instead of waiting out
// the full window.
func TestProcessConnectorJobGivesUpAfterBackoffBudget(t *testing.T) {
	resetWorkerGlobals()
	oldBudget := imageBackoffWaitBudget
	imageBackoffWaitBudget = 50 * time.Millisecond
	defer func() { imageBackoffWaitBudget = oldBudget }()

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	image := "ghcr.io/open-asm/nuclei:1.0"
	// Window far longer than the budget: Allow never flips before giving up.
	backoff := execution.NewImageBackoffWithSchedule(time.Hour, 2*time.Hour)
	backoff.RecordFailure(image, "container exited early with code 137")
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-budget-1", Tool: "nuclei", Image: image}, nil
	}

	start := time.Now()
	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, events, mgr, proxy, func() {})

	if !hadJob {
		t.Fatal("expected hadJob=true")
	}
	if usedAsync {
		t.Fatal("expected usedAsync=false: the job gives up without running")
	}
	if fakeRT.CreateCount != 0 {
		t.Fatalf("expected 0 Create calls while giving up, got %d", fakeRT.CreateCount)
	}
	if waited := time.Since(start); waited > 5*time.Second {
		t.Fatalf("job waited %s — the budget must cap the wait", waited)
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 failure submission, got %d", len(results))
	}
	if !results[0].isError || !strings.Contains(results[0].raw, "still backing off") {
		t.Fatalf("expected a single 'still backing off' error, got %q", results[0].raw)
	}
}

// TestTailBufferCapTests tests the ring buffer trims to maxLines and maxBytes.
func TestTailBufferCapTests(t *testing.T) {
	var tb tailBuffer
	for i := 0; i < tailMaxLines+10; i++ {
		tb.append("line")
	}
	if len(tb.lines) != tailMaxLines {
		t.Fatalf("expected tail capped at %d lines, got %d", tailMaxLines, len(tb.lines))
	}

	var big tailBuffer
	big.append(strings.Repeat("x", tailMaxBytes+1000))
	if got := len(big.String()); got != tailMaxBytes {
		t.Fatalf("expected single over-long line truncated to %d bytes, got %d", tailMaxBytes, got)
	}

	if tb.String() == "" {
		t.Fatal("expected non-empty tail after appends")
	}
}

// A connector may exit with an error after it reported Done (the SDK does so
// after it gave up on an adapter). The result it sent before is complete.
func TestExitAfterDoneDoesNotCutTheResult(t *testing.T) {
	resetWorkerGlobals()
	oldInterval := healthPollInterval
	healthPollInterval = 5 * time.Millisecond
	defer func() { healthPollInterval = oldInterval }()

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	fakeRT.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{ExitCode: 1} })
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0"})
	if err != nil {
		t.Fatal(err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-exit", category: "vulnerabilities", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)
	proxy.ForwardResult(execID, nil, []*connectorpb.Finding{{Name: "CVE-2024-0001"}})
	proxy.MarkDone(execID)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, make(chan TuiEvent, 256), proxy, resultCh, time.Now(), time.Minute, mgr, nil)
		close(done)
	}()
	time.Sleep(20 * healthPollInterval) // several polls see the exit
	proxy.OnConnectorDown(execID)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the job never finished")
	}
	r := jobsSrv.getResults()
	if len(r) != 1 || r[0].isError || r[0].partialReason != "" || len(r[0].vulns) != 1 {
		t.Fatalf("core got %+v, want the complete result", r)
	}
}

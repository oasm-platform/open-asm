package worker

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/runtime"
)

type processResult struct{ hadJob, usedAsync bool }

func waitResult(t *testing.T, done <-chan processResult, within time.Duration) processResult {
	t.Helper()
	select {
	case r := <-done:
		return r
	case <-time.After(within):
		t.Fatalf("processJob still running %s after the cancel", within)
		return processResult{}
	}
}

func waitStarting(t *testing.T, jobID string) {
	t.Helper()
	waitFor(t, 3*time.Second, func() bool {
		bridgeMu.Lock()
		defer bridgeMu.Unlock()
		claims := starting[jobID]
		return len(claims) > 0 && claims[len(claims)-1].stop != nil
	})
}

func assertCancelledReport(t *testing.T, jobsSrv *testJobsServer, jobID string) {
	t.Helper()
	results := jobsSrv.getResults()
	if len(results) != 1 || results[0].jobID != jobID || !results[0].isError || !strings.Contains(results[0].raw, "cancelled: cancelled by user") {
		t.Fatalf("expected one 'cancelled: cancelled by user' error for %s, got %+v", jobID, results)
	}
}

// #994: a job waiting out its image backoff is IN_PROGRESS on core but has no
// container yet. A cancel then must end the wait; before the fix it was
// dropped and the container started once the window expired.
func TestCancelWhileWaitingForImageBackoffNeverStartsContainer(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	image := "ghcr.io/open-asm/nuclei:1.0"
	backoff := execution.NewImageBackoffWithSchedule(time.Hour, 2*time.Hour)
	backoff.RecordFailure(image, "container exited early with code 137")
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-cancel-backoff", Tool: "nuclei", Image: image}, nil
	}
	job := pullJob(t, client)
	done := make(chan processResult, 1)
	go func() {
		hadJob, usedAsync := processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() {})
		done <- processResult{hadJob, usedAsync}
	}()
	waitStarting(t, job.Id)

	if execs, _ := cancelJob(job.Id, "cancelled by user", runGeneration{}, time.Now()); len(execs) != 0 {
		t.Fatalf("no execution exists yet, got %v to stop", execs)
	}

	r := waitResult(t, done, 3*time.Second)
	if !r.hadJob || r.usedAsync {
		t.Fatalf("got hadJob=%t usedAsync=%t, want true/false", r.hadJob, r.usedAsync)
	}
	if n := fakeRT.CreateCallCount(); n != 0 {
		t.Fatalf("a cancelled job must never create a container, got %d", n)
	}
	assertCancelledReport(t, jobsSrv, job.Id)
}

// A cancel during the container create (an image pull can take minutes) must
// abort it, remove nothing it did not create, and not back the image off: a
// user cancel says nothing about the image.
func TestCancelDuringContainerCreateAbortsIt(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	fakeRT.CreateDelay = time.Minute
	creating := make(chan struct{})
	var once sync.Once
	fakeRT.OnCreate = func() { once.Do(func() { close(creating) }) }
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	image := "ghcr.io/open-asm/cancel-pull:1.0"
	oldBackoff := swapImageBackoff(execution.NewImageBackoff())
	defer func() { imageBackoff = oldBackoff }()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-cancel-pull", Tool: "nuclei", Image: image}, nil
	}
	job := pullJob(t, client)
	done := make(chan processResult, 1)
	go func() {
		hadJob, usedAsync := processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() {})
		done <- processResult{hadJob, usedAsync}
	}()
	select {
	case <-creating:
	case <-time.After(3 * time.Second):
		t.Fatal("the job never reached the container create")
	}

	cancelJob(job.Id, "cancelled by user", runGeneration{}, time.Now())

	r := waitResult(t, done, 3*time.Second)
	if !r.hadJob || r.usedAsync {
		t.Fatalf("got hadJob=%t usedAsync=%t, want true/false", r.hadJob, r.usedAsync)
	}
	if fakeRT.CreateCallCount() != 0 || fakeRT.LiveCount() != 0 {
		t.Fatalf("creates=%d live=%d, want the create aborted", fakeRT.CreateCallCount(), fakeRT.LiveCount())
	}
	if ok, _ := imageBackoff.Allow(image); !ok {
		t.Fatal("a user cancel must not back the image off")
	}
	assertCancelledReport(t, jobsSrv, job.Id)
}

// The cancel can reach the worker before the claim response that delivered
// the job (core commits the claim, then builds the response). It is kept
// and applied when the job shows up.
func TestCancelArrivingBeforeTheClaimIsApplied(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-cancel-early", Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0"}, nil
	}
	claimedAt := time.Now()
	job := pullJob(t, client)
	cancelJob(job.Id, "cancelled by user", runGeneration{}, claimedAt.Add(time.Millisecond))
	trackClaimedJobs([]*pb.Job{job}, claimedAt)

	hadJob, usedAsync := processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() {})
	if !hadJob || usedAsync {
		t.Fatalf("got hadJob=%t usedAsync=%t, want true/false", hadJob, usedAsync)
	}
	if n := fakeRT.CreateCallCount(); n != 0 {
		t.Fatalf("a job cancelled before its claim arrived must not start, got %d creates", n)
	}
	assertCancelledReport(t, jobsSrv, job.Id)
}

// A cancel that arrived before a claim was even requested belongs to an
// earlier run of the job (re-run reuses the id): the new claim runs.
func TestEarlierCancelDoesNotStopALaterClaim(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-rerun", Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0"}, nil
	}
	cancelledAt := time.Now()
	cancelJob("job-rerun", "cancelled by user", runGeneration{}, cancelledAt)
	job := pullJob(t, client)
	trackClaimedJobs([]*pb.Job{job}, cancelledAt.Add(time.Millisecond))

	releaseCh := make(chan struct{}, 1)
	hadJob, usedAsync := processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() { releaseCh <- struct{}{} })
	if !hadJob || !usedAsync {
		t.Fatalf("got hadJob=%t usedAsync=%t, want the re-run to start", hadJob, usedAsync)
	}
	execID, ok := findExecutionByJob(job.Id)
	if !ok {
		t.Fatal("re-run has no execution")
	}
	proxy.OnConnectorDown(execID)
	select {
	case <-releaseCh:
	case <-time.After(5 * time.Second):
		t.Fatal("drain did not finish")
	}
}

// A running execution is handed to the caller to stop exactly once: a
// repeated cancel (core replays cancels after a stream reconnect) must not
// tear it down twice.
func TestCancelJobReturnsARunningExecutionOnce(t *testing.T) {
	resetWorkerGlobals()
	bridgeMu.Lock()
	bridge["exec-7"] = &bridgeEntry{jobID: "job-7"}
	bridgeMu.Unlock()

	if got, _ := cancelJob("job-7", "cancelled by user", runGeneration{}, time.Now()); len(got) != 1 || got[0] != "exec-7" {
		t.Fatalf("first cancel = %v, want [exec-7]", got)
	}
	if got, _ := cancelJob("job-7", "cancelled by user", runGeneration{}, time.Now()); len(got) != 0 {
		t.Fatalf("second cancel = %v, want nothing", got)
	}
	bridgeMu.Lock()
	_, remembered := earlyCancels["job-7"]
	bridgeMu.Unlock()
	if remembered {
		t.Fatal("a cancel that found its job must not be kept for a later claim")
	}
}

// Cancels for jobs this worker never sees are bounded in count and age.
func TestEarlyCancelsAreBounded(t *testing.T) {
	resetWorkerGlobals()
	now := time.Now()
	cancelJob("old", "x", runGeneration{}, now.Add(-earlyCancelTTL-time.Second))
	// Checked before the cap is reached: evicting the oldest at the cap
	// would drop it too.
	cancelJob("job-first", "x", runGeneration{}, now)
	bridgeMu.Lock()
	_, old := earlyCancels["old"]
	bridgeMu.Unlock()
	if old {
		t.Fatal("an expired early cancel was kept")
	}

	for i := 0; i < maxEarlyCancels+10; i++ {
		cancelJob(fmt.Sprintf("job-%d", i), "x", runGeneration{}, now)
	}
	bridgeMu.Lock()
	n := len(earlyCancels)
	bridgeMu.Unlock()
	if n > maxEarlyCancels {
		t.Fatalf("kept %d early cancels, cap is %d", n, maxEarlyCancels)
	}
}

// A killed scan never sends Done, which the drain would otherwise take for a
// broken image: cancelling a run must not hold back that image's next jobs.
func TestCancelOfARunningJobDoesNotBackTheImageOff(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	image := "ghcr.io/open-asm/cancel-running:1.0"
	oldBackoff := swapImageBackoff(execution.NewImageBackoff())
	defer func() { imageBackoff = oldBackoff }()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-cancel-running", Tool: "nuclei", Image: image}, nil
	}
	released := make(chan struct{}, 1)
	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, make(chan TuiEvent, 256), mgr, proxy,
		func() { released <- struct{}{} })
	if !hadJob || !usedAsync {
		t.Fatalf("got hadJob=%t usedAsync=%t, want a running job", hadJob, usedAsync)
	}

	execs, _ := cancelJob("job-cancel-running", "cancelled by user", runGeneration{}, time.Now())
	if len(execs) != 1 {
		t.Fatalf("cancel returned %v, want the running execution", execs)
	}
	stopCancelledExecution(mgr, proxy, NewTuiLogger(nil, "Jobs"), "job-cancel-running", execs[0], "cancelled by user")
	select {
	case <-released:
	case <-time.After(5 * time.Second):
		t.Fatal("drain did not finish after the cancel")
	}

	if ok, _ := imageBackoff.Allow(image); !ok {
		t.Fatal("a user cancel must not back the image off")
	}
	assertCancelledReport(t, jobsSrv, "job-cancel-running")
}

// The kill closes the connector stream, and the drain may finalize the job
// right then: the cancel reason must already be there to pick up.
func TestStopCancelledExecutionSetsTheReasonBeforeTheKill(t *testing.T) {
	resetWorkerGlobals()
	_, _, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0", JobID: "job-kill"})
	if err != nil {
		t.Fatalf("Submit: %v", err)
	}
	var atKill string
	fakeRT.SetInspectFn(func() runtime.InspectResult {
		if msg, ok := proxy.PopError(execID); ok {
			atKill = msg
			proxy.SetError(execID, msg)
		}
		return runtime.InspectResult{}
	})

	stopCancelledExecution(mgr, proxy, NewTuiLogger(nil, "Jobs"), "job-kill", execID, "cancelled by user")

	if atKill != "cancelled: cancelled by user" {
		t.Fatalf("drain error during the kill = %q, want the cancel reason", atKill)
	}
	if msg, ok := proxy.PopError(execID); !ok || msg != "cancelled: cancelled by user" {
		t.Fatalf("drain error = %q, %t", msg, ok)
	}
}

// A cancel that races normal completion finds the execution already gone:
// that is routine, not an error worth an ERROR line.
func TestStopCancelledExecutionOfAFinishedOneIsNotAnError(t *testing.T) {
	resetWorkerGlobals()
	mgr := execution.NewManager(runtime.NewFakeRuntime(), 0)
	events := make(chan TuiEvent, 16)

	stopCancelledExecution(mgr, connector.NewProxy(), NewTuiLogger(events, "Jobs"), "job-done", "exec-gone", "cancelled by user")

	close(events)
	var levels []string
	for ev := range events {
		levels = append(levels, ev.ActivityLevel+": "+ev.Message)
		if ev.ActivityLevel == "error" {
			t.Fatalf("logged %q at error, want info", ev.Message)
		}
	}
	if len(levels) != 1 || !strings.Contains(levels[0], "already finished") {
		t.Fatalf("logs = %v, want one 'already finished' info line", levels)
	}
}

// A cancel that lands after the container was created, but before the bridge
// knows the execution, finds nothing to stop: registering it must.
func TestCancelBetweenCreateAndBridgeStopsTheContainer(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	const jobID = "job-cancel-created"
	// The fake create ignores the cancelled ctx and succeeds, like a Docker
	// create that finished as the cancel came in.
	fakeRT.OnCreate = func() { cancelJob(jobID, "cancelled by user", runGeneration{}, time.Now()) }
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	oldBackoff := swapImageBackoff(execution.NewImageBackoff())
	defer func() { imageBackoff = oldBackoff }()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: jobID, Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0"}, nil
	}
	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, make(chan TuiEvent, 256), mgr, proxy, func() {})
	if !hadJob || usedAsync {
		t.Fatalf("got hadJob=%t usedAsync=%t, want true/false", hadJob, usedAsync)
	}
	if fakeRT.CreateCallCount() != 1 || fakeRT.LiveCount() != 0 {
		t.Fatalf("creates=%d live=%d, want the created container removed", fakeRT.CreateCallCount(), fakeRT.LiveCount())
	}
	if _, ok := findExecutionByJob(jobID); ok {
		t.Fatal("a cancelled execution was left in the bridge")
	}
	if execID := fakeRT.CreateSpecs[0].ExecID; proxy.Has(execID) {
		t.Fatalf("result channel of %s left registered in the proxy", execID)
	}
	assertCancelledReport(t, jobsSrv, jobID)
}

// A cancel right after the bridge registration, before the drain's result
// channel exists, must still end the drain at once, with the cancel reason,
// not after the connect timeout.
func TestCancelRightAfterTheBridgeEndsTheDrain(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	jobsSrv.nextFn = func() (*pb.Job, error) {
		return &pb.Job{Id: "job-cancel-bridged", Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0"}, nil
	}
	oldBackoff := swapImageBackoff(execution.NewImageBackoff())
	defer func() { imageBackoff = oldBackoff }()
	job := pullJob(t, client)
	// processJob takes activeJobsMu right after the bridge registration:
	// holding it parks the job there.
	activeJobsMu.Lock()
	locked := true
	defer func() {
		if locked {
			activeJobsMu.Unlock()
		}
	}()
	released := make(chan struct{}, 1)
	go processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() { released <- struct{}{} })
	waitFor(t, 3*time.Second, func() bool {
		_, ok := findExecutionByJob(job.Id)
		return ok
	})

	execs, _ := cancelJob(job.Id, "cancelled by user", runGeneration{}, time.Now())
	if len(execs) != 1 {
		t.Fatalf("cancel returned %v, want the running execution", execs)
	}
	stopCancelledExecution(mgr, proxy, NewTuiLogger(nil, "Jobs"), job.Id, execs[0], "cancelled by user")
	activeJobsMu.Unlock()
	locked = false

	select {
	case <-released:
	case <-time.After(5 * time.Second):
		t.Fatal("drain did not finish after the cancel")
	}
	assertCancelledReport(t, jobsSrv, job.Id)
}

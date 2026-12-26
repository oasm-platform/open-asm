package worker

import (
	"context"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	pb "oasm-worker/internal/gen/jobs_registry"
)

func gen(v int32) runGeneration { return generationOf(&v) }

func startCancelled(s *jobStart) bool {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	return s.cancelled
}

// #1015: core cancelled run 0, the user re-ran the job and this worker
// claimed run 1 before the cancel frame landed. Run 1 must keep going.
func TestStaleCancelLeavesAStartingRerun(t *testing.T) {
	resetWorkerGlobals()
	tracked := trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(1)}}, time.Now())

	execs, stale := cancelJob("job-g", "cancelled by user", gen(0), time.Now())
	if len(execs) != 0 || !stale {
		t.Fatalf("stale cancel = %v, stale=%t; want nothing to stop and stale", execs, stale)
	}
	if startCancelled(tracked["job-g"]) {
		t.Fatal("a cancel of run 0 stopped run 1")
	}

	if _, stale := cancelJob("job-g", "cancelled by user", gen(1), time.Now()); stale {
		t.Fatal("a cancel of the claimed run was reported stale")
	}
	if !startCancelled(tracked["job-g"]) {
		t.Fatal("a cancel of the claimed run did not stop it")
	}
}

// The bridge entry takes the run of its start phase, so a stale cancel also
// leaves a running container alone.
func TestStaleCancelLeavesARunningRerun(t *testing.T) {
	resetWorkerGlobals()
	start := trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(1)}}, time.Now())["job-g"]
	if _, cancelled := registerBridge("exec-g", &bridgeEntry{jobID: "job-g"}, start); cancelled {
		t.Fatal("nothing cancelled the job yet")
	}
	untrackClaimedJob("job-g", start)

	if execs, stale := cancelJob("job-g", "cancelled by user", gen(0), time.Now()); len(execs) != 0 || !stale {
		t.Fatalf("stale cancel = %v, stale=%t; want nothing to stop and stale", execs, stale)
	}
	if execs, _ := cancelJob("job-g", "cancelled by user", gen(1), time.Now()); len(execs) != 1 || execs[0] != "exec-g" {
		t.Fatalf("matching cancel = %v, want [exec-g]", execs)
	}
}

// A job re-run while it still ran here leaves that run behind; a cancel of
// the newer run stops it too, as an id-only cancel did.
func TestNewerRunCancelStopsAnOlderExecution(t *testing.T) {
	resetWorkerGlobals()
	bridgeMu.Lock()
	bridge["exec-old"] = &bridgeEntry{jobID: "job-g", gen: gen(0)}
	bridgeMu.Unlock()

	if execs, _ := cancelJob("job-g", "cancelled by user", gen(1), time.Now()); len(execs) != 1 {
		t.Fatalf("cancel of run 1 = %v, want the run 0 execution", execs)
	}
}

// A stale cancel that arrived before the re-run's claim response is kept,
// but the claim of the later run does not apply it, whatever the timing.
func TestStaleEarlyCancelDoesNotStopTheClaim(t *testing.T) {
	resetWorkerGlobals()
	claimedAt := time.Now()
	cancelJob("job-g", "cancelled by user", gen(0), claimedAt.Add(time.Millisecond))

	tracked := trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(1)}}, claimedAt)
	if startCancelled(tracked["job-g"]) {
		t.Fatal("an early cancel of run 0 stopped the claim of run 1")
	}
}

// With both generations the run decides, not the clock.
func TestMatchingEarlyCancelStopsTheClaim(t *testing.T) {
	resetWorkerGlobals()
	claimedAt := time.Now()
	cancelJob("job-g", "cancelled by user", gen(1), claimedAt.Add(-time.Millisecond))

	tracked := trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(1)}}, claimedAt)
	if !startCancelled(tracked["job-g"]) {
		t.Fatal("an early cancel of the claimed run did not stop it")
	}
}

// A late cancel of an earlier run (a delayed publish) must not replace the
// early cancel of the run being claimed.
func TestLateStaleEarlyCancelKeepsTheNewerOne(t *testing.T) {
	resetWorkerGlobals()
	claimedAt := time.Now()
	cancelJob("job-g", "cancelled by user", gen(2), claimedAt.Add(time.Millisecond))
	cancelJob("job-g", "cancelled by user", gen(1), claimedAt.Add(2*time.Millisecond))

	tracked := trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(2)}}, claimedAt)
	if !startCancelled(tracked["job-g"]) {
		t.Fatal("a late cancel of run 1 undid the early cancel of run 2")
	}
}

// An older core on either side sends no generation: the job id alone decides.
func TestCancelWithoutAGenerationOnEitherSideStopsTheJob(t *testing.T) {
	resetWorkerGlobals()
	fromOldCore := trackClaimedJobs([]*pb.Job{{Id: "job-a"}}, time.Now())["job-a"]
	cancelJob("job-a", "cancelled by user", gen(4), time.Now())
	if !startCancelled(fromOldCore) {
		t.Fatal("a claim without a generation must take any cancel of its id")
	}

	claimed := trackClaimedJobs([]*pb.Job{{Id: "job-b", RunGeneration: proto.Int32(4)}}, time.Now())["job-b"]
	cancelJob("job-b", "cancelled by user", runGeneration{}, time.Now())
	if !startCancelled(claimed) {
		t.Fatal("a cancel without a generation must stop the job")
	}
}

// End to end: a re-run waiting out its image backoff ignores the stale cancel
// and stops on the cancel of its own run.
func TestStaleCancelDoesNotEndTheRerunBackoffWait(t *testing.T) {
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
		return &pb.Job{Id: "job-rerun-backoff", Tool: "nuclei", Image: image, RunGeneration: proto.Int32(2)}, nil
	}
	job := pullJob(t, client)
	done := make(chan processResult, 1)
	go func() {
		hadJob, usedAsync := processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() {})
		done <- processResult{hadJob, usedAsync}
	}()
	waitStarting(t, job.Id)

	cancelJob(job.Id, "cancelled by user", gen(1), time.Now())
	select {
	case <-done:
		t.Fatal("a cancel of run 1 ended run 2")
	case <-time.After(200 * time.Millisecond):
	}

	cancelJob(job.Id, "cancelled by user", gen(2), time.Now())
	waitResult(t, done, 3*time.Second)
	assertCancelledReport(t, jobsSrv, job.Id)
}

// A re-run keeps the job id and can be claimed while the earlier run is still
// starting here: the re-claim must not take the earlier run's place, or a
// cancel replayed for that run cannot reach it and it goes on to scan.
func TestReclaimLeavesTheEarlierStartingRunCancellable(t *testing.T) {
	resetWorkerGlobals()
	claim := func(v int32) (*pb.Job, *jobStart) {
		job := &pb.Job{Id: "job-g", RunGeneration: proto.Int32(v)}
		return job, trackClaimedJobs([]*pb.Job{job}, time.Now())["job-g"]
	}
	firstJob, first := claim(0)
	_, second := claim(1)

	// The earlier run's goroutine gets its own entry, and ending it leaves
	// the re-claim's in place.
	_, got, done := beginJobStart(context.Background(), firstJob)
	if got != first {
		t.Fatal("the earlier run took the re-claim's start entry")
	}

	if _, stale := cancelJob("job-g", "cancelled by user", gen(0), time.Now()); stale {
		t.Fatal("the cancel of the earlier run was reported stale")
	}
	if !startCancelled(first) {
		t.Fatal("the cancel of run 0 did not reach it")
	}
	if startCancelled(second) {
		t.Fatal("a cancel of run 0 stopped run 1")
	}
	done()

	cancelJob("job-g", "cancelled by user", gen(1), time.Now())
	if !startCancelled(second) {
		t.Fatal("ending run 0 dropped the start entry of run 1")
	}
}

// End to end: both runs wait out the image backoff; each cancel ends its own.
func TestCancelReachesEachOfTwoStartingRuns(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()

	image := "ghcr.io/open-asm/nuclei:1.0"
	backoff := execution.NewImageBackoffWithSchedule(time.Hour, 2*time.Hour)
	backoff.RecordFailure(image, "container exited early with code 137")
	oldBackoff := swapImageBackoff(backoff)
	defer func() { imageBackoff = oldBackoff }()

	start := func(v int32) chan processResult {
		jobsSrv.nextFn = func() (*pb.Job, error) {
			return &pb.Job{Id: "job-two-runs", Tool: "nuclei", Image: image, RunGeneration: proto.Int32(v)}, nil
		}
		job := pullJob(t, client)
		trackClaimedJobs([]*pb.Job{job}, time.Now())
		done := make(chan processResult, 1)
		go func() {
			hadJob, usedAsync := processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, proxy, func() {})
			done <- processResult{hadJob, usedAsync}
		}()
		waitStarting(t, job.Id)
		return done
	}
	first := start(0)
	second := start(1)

	cancelJob("job-two-runs", "cancelled by user", gen(0), time.Now())
	waitResult(t, first, 3*time.Second)
	select {
	case <-second:
		t.Fatal("a cancel of run 0 ended run 1")
	case <-time.After(200 * time.Millisecond):
	}

	cancelJob("job-two-runs", "cancelled by user", gen(1), time.Now())
	waitResult(t, second, 3*time.Second)
	results := jobsSrv.getResults()
	if len(results) != 2 || results[0].runGeneration == nil || *results[0].runGeneration != 0 ||
		results[1].runGeneration == nil || *results[1].runGeneration != 1 {
		t.Fatalf("expected the cancelled reports of run 0 then run 1, got %+v", results)
	}
}

// The claim of run 1 can still be in flight while run 0 is here. A cancel of
// run 1 stops run 0 too, but must also be kept for that claim.
func TestCancelOfARunStillInFlightIsRememberedBesideAnOlderRun(t *testing.T) {
	claimRun := func(v int32, claimedAt time.Time) *jobStart {
		return trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(v)}}, claimedAt)["job-g"]
	}
	olderRun := map[string]func(t *testing.T) (stoppedOlder func(execs []string) bool){
		"starting": func(*testing.T) func([]string) bool {
			s := claimRun(0, time.Now())
			return func([]string) bool { return startCancelled(s) }
		},
		"running": func(t *testing.T) func([]string) bool {
			s := claimRun(0, time.Now())
			if _, cancelled := registerBridge("exec-g", &bridgeEntry{jobID: "job-g"}, s); cancelled {
				t.Fatal("nothing cancelled the job yet")
			}
			untrackClaimedJob("job-g", s)
			return func(execs []string) bool { return len(execs) == 1 && execs[0] == "exec-g" }
		},
	}
	for name, setup := range olderRun {
		t.Run(name, func(t *testing.T) {
			resetWorkerGlobals()
			stoppedOlder := setup(t)
			claimedAt := time.Now()

			execs, stale := cancelJob("job-g", "cancelled by user", gen(1), claimedAt.Add(time.Millisecond))
			if stale || !stoppedOlder(execs) {
				t.Fatalf("cancel of run 1 = %v, stale=%t; want run 0 stopped too", execs, stale)
			}
			if !startCancelled(claimRun(1, claimedAt)) {
				t.Fatal("the claim of run 1 started despite its cancel")
			}
		})
	}
}

// A cancel whose own run is here is not kept for a later claim.
func TestCancelOfARunThatIsHereIsNotRemembered(t *testing.T) {
	resetWorkerGlobals()
	for _, v := range []int32{0, 1} {
		trackClaimedJobs([]*pb.Job{{Id: "job-g", RunGeneration: proto.Int32(v)}}, time.Now())
	}

	cancelJob("job-g", "cancelled by user", gen(1), time.Now())

	bridgeMu.Lock()
	_, remembered := earlyCancels["job-g"]
	bridgeMu.Unlock()
	if remembered {
		t.Fatal("kept a cancel that reached its run")
	}
}

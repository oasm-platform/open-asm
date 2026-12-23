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

package worker

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// A job core cancels can be anywhere on this worker: claimed and waiting for
// an image backoff, a pool slot or an image pull (no container yet), running
// in a container, or not delivered yet (the claim response is still on its
// way). Core addresses the job by id, so the worker tracks each stage under
// bridgeMu: `starting` from the claim until the job is handed to its drain,
// `bridge` while a container runs it, `earlyCancels` for a cancel that came
// first. Holding one lock makes the hand-offs atomic: a cancel sees the job
// in exactly the stage that will act on it.
//
// A re-run keeps the job id, so each stage also keeps the run generation the
// claim carried. A cancel of an earlier run, which can land after this worker
// claimed the re-run (live, or replayed on a reconnect), leaves it alone.

// runGeneration is core's run counter of a job (Job.run_generation, the
// jobs.retryCount of the claim). Core only ever raises it, and a re-run
// raises it. An older core sends none: then only the job id is compared.
type runGeneration struct {
	value int32
	known bool
}

func generationOf(v *int32) runGeneration {
	if v == nil {
		return runGeneration{}
	}
	return runGeneration{value: *v, known: true}
}

// stops reports whether a cancel of generation c applies to a run of
// generation run. A lower one cancelled an earlier run. A higher one means
// core already moved past this run (a job re-run while it still ran here),
// and an id-only cancel stopped such a run too.
func (c runGeneration) stops(run runGeneration) bool {
	return !c.known || !run.known || c.value >= run.value
}

// targets reports whether run is the run a cancel of generation c names, not
// just an older one it stops too. Without both generations the id decides.
func (c runGeneration) targets(run runGeneration) bool {
	return !c.known || !run.known || c.value == run.value
}

func (c runGeneration) String() string {
	if !c.known {
		return "unknown"
	}
	return strconv.Itoa(int(c.value))
}

// jobCancelledError is the cause of a start context core cancelled.
type jobCancelledError struct{ reason string }

func (e *jobCancelledError) Error() string { return "cancelled: " + e.reason }

// jobCancelReason reports whether ctx ended because core cancelled the job.
func jobCancelReason(ctx context.Context) (string, bool) {
	var cancelled *jobCancelledError
	if errors.As(context.Cause(ctx), &cancelled) {
		return cancelled.reason, true
	}
	return "", false
}

// jobStart is a claimed job that has no running container yet.
type jobStart struct {
	// job is the claim this entry belongs to: each claim response carries its
	// own message, even when a re-run repeats the id.
	job       *pb.Job
	gen       runGeneration
	cancelled bool
	reason    string
	// stop ends the start phase's context; nil until that phase begins.
	stop context.CancelCauseFunc
}

func (s *jobStart) cancel(reason string) {
	if s.cancelled {
		return
	}
	s.cancelled, s.reason = true, reason
	if s.stop != nil {
		s.stop(&jobCancelledError{reason})
	}
}

type earlyCancel struct {
	at     time.Time
	reason string
	gen    runGeneration
}

const (
	// earlyCancelTTL outlives any claim request (claimTimeout, 30 s): a cancel
	// only applies to a claim that was already in flight when it arrived.
	earlyCancelTTL  = 2 * time.Minute
	maxEarlyCancels = 1024
)

var (
	starting     = make(map[string][]*jobStart) // one per claim; guarded by bridgeMu
	earlyCancels = make(map[string]earlyCancel) // guarded by bridgeMu
)

// trackClaimedJobs records freshly claimed jobs, so a cancel arriving before
// their goroutine starts still reaches them. An early cancel applies when its
// generation covers the claim's. Without both generations, claimedAt decides:
// it is when the claim was requested, and an earlier cancel of the same id
// belongs to a previous run of the job (a re-run keeps the id), since core can
// only cancel a claim it already committed.
func trackClaimedJobs(jobs []*pb.Job, claimedAt time.Time) map[string]*jobStart {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	tracked := make(map[string]*jobStart, len(jobs))
	for _, job := range jobs {
		id := job.GetId()
		s := &jobStart{job: job, gen: generationOf(job.RunGeneration)}
		if early, ok := earlyCancels[id]; ok {
			delete(earlyCancels, id)
			applies := early.at.After(claimedAt)
			if early.gen.known && s.gen.known {
				applies = early.gen.stops(s.gen)
			}
			if applies {
				s.cancel(early.reason)
			}
		}
		starting[id] = append(starting[id], s)
		tracked[id] = s
	}
	return tracked
}

// untrackClaimedJob drops one claim's start entry. Entries of other claims of
// the same id stay.
func untrackClaimedJob(id string, s *jobStart) {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	rest := slices.DeleteFunc(starting[id], func(other *jobStart) bool { return other == s })
	if len(rest) == 0 {
		delete(starting, id)
		return
	}
	starting[id] = rest
}

// beginJobStart opens the start phase of a job: the returned context ends when
// core cancels the job, with a *jobCancelledError cause. done ends the phase.
func beginJobStart(ctx context.Context, job *pb.Job) (startCtx context.Context, s *jobStart, done func()) {
	id := job.GetId()
	startCtx, stop := context.WithCancelCause(ctx)
	bridgeMu.Lock()
	if i := slices.IndexFunc(starting[id], func(c *jobStart) bool { return c.job == job }); i >= 0 {
		s = starting[id][i]
	} else {
		s = &jobStart{job: job, gen: generationOf(job.RunGeneration)}
		starting[id] = append(starting[id], s)
	}
	s.stop = stop
	if s.cancelled {
		stop(&jobCancelledError{s.reason})
	}
	bridgeMu.Unlock()
	return startCtx, s, func() {
		untrackClaimedJob(id, s)
		stop(nil)
	}
}

// registerBridge hands a started execution to the bridge, so later cancels
// reach its container, unless core cancelled the job first: then it reports
// the reason and registers nothing, and the caller stops the execution.
func registerBridge(execID string, entry *bridgeEntry, s *jobStart) (cancelReason string, cancelled bool) {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	if s.cancelled {
		return s.reason, true
	}
	entry.gen = s.gen
	bridge[execID] = entry
	return "", false
}

// cancelJob routes core's cancel of a run of a job to wherever that run is on
// this worker. It returns the running executions the caller must stop; each
// is returned once, so a repeated cancel never stops a container twice. stale
// reports that the job is here only as a later run, which the cancel leaves
// alone.
func cancelJob(jobID, reason string, gen runGeneration, now time.Time) (execs []string, stale bool) {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	// known: the cancel stops something here. here: that includes the run it
	// names.
	known, here := false, false
	for execID, entry := range bridge {
		if entry == nil || entry.jobID != jobID {
			continue
		}
		if !gen.stops(entry.gen) {
			stale = true
			continue
		}
		known = true
		here = here || gen.targets(entry.gen)
		if !entry.cancelling {
			entry.cancelling = true
			execs = append(execs, execID)
		}
	}
	for _, s := range starting[jobID] {
		if gen.stops(s.gen) {
			known = true
			here = here || gen.targets(s.gen)
			s.cancel(reason)
		} else {
			stale = true
		}
	}
	if !here {
		// The claim of the run it names may still be on its way, also while an
		// older or later run is here; a later run's claim ignores it.
		rememberEarlyCancel(jobID, reason, gen, now)
	}
	return execs, stale && !known
}

// rememberEarlyCancel keeps a cancel for a run not seen yet. Expired entries
// go first; at the cap the oldest one makes room. A late cancel of an earlier
// run never replaces one of a later run: the later one still stops its claim,
// and the earlier one stops nothing a later claim would run. The kept entry
// keeps its own time, so the clock rule still sees when that cancel came.
func rememberEarlyCancel(jobID, reason string, gen runGeneration, now time.Time) {
	if kept, ok := earlyCancels[jobID]; ok && kept.gen.known && gen.known && gen.value < kept.gen.value &&
		now.Sub(kept.at) <= earlyCancelTTL {
		return
	}
	for id, early := range earlyCancels {
		if now.Sub(early.at) > earlyCancelTTL {
			delete(earlyCancels, id)
		}
	}
	if _, ok := earlyCancels[jobID]; !ok && len(earlyCancels) >= maxEarlyCancels {
		oldest, found := "", false
		var oldestAt time.Time
		for id, early := range earlyCancels {
			if !found || early.at.Before(oldestAt) {
				oldest, oldestAt, found = id, early.at, true
			}
		}
		delete(earlyCancels, oldest)
	}
	earlyCancels[jobID] = earlyCancel{at: now, reason: reason, gen: gen}
}

// stopCancelledExecution kills a running execution core cancelled and makes
// its drain finalize the job with the cancel reason instead of the generic
// "disconnected before Done". The reason is set first: the kill closes the
// connector stream, which can end the drain before Kill returns.
func stopCancelledExecution(mgr *execution.Manager, proxy *connector.Proxy, log *TuiLogger, jobID, execID, reason string) {
	if proxy != nil {
		proxy.SetError(execID, (&jobCancelledError{reason}).Error())
	}
	if mgr != nil {
		cleanupCtx, cancelCleanup := newDetachedCleanupContext()
		err := mgr.Kill(cleanupCtx, execID)
		switch {
		case errors.Is(err, execution.ErrNotFound):
			// The cancel raced normal completion: nothing left to stop.
			log.Info("[%s] Execution %s already finished", jobID, execID)
		case err != nil:
			log.ErrorE(fmt.Sprintf("[%s] Failed to stop execution %s", jobID, execID), err)
		}
		cancelCleanup()
	}
	if proxy != nil {
		proxy.OnConnectorDown(execID)
	}
}

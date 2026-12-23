package worker

import (
	"context"
	"errors"
	"fmt"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// A job core cancels can be anywhere on this worker: claimed and waiting for
// an image backoff, a pool slot or an image pull (no container yet), running
// in a container, or not delivered yet (the claim response is still on its
// way). Core only knows the job id, so the worker tracks each stage under
// bridgeMu: `starting` from the claim until the job is handed to its drain,
// `bridge` while a container runs it, `earlyCancels` for a cancel that came
// first. Holding one lock makes the hand-offs atomic: a cancel sees the job
// in exactly the stage that will act on it.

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
}

const (
	// earlyCancelTTL outlives any claim request (claimTimeout, 30 s): a cancel
	// only applies to a claim that was already in flight when it arrived.
	earlyCancelTTL  = 2 * time.Minute
	maxEarlyCancels = 1024
)

var (
	starting     = make(map[string]*jobStart)   // guarded by bridgeMu
	earlyCancels = make(map[string]earlyCancel) // guarded by bridgeMu
)

// trackClaimedJobs records freshly claimed jobs, so a cancel arriving before
// their goroutine starts still reaches them. claimedAt is when the claim was
// requested: an earlier cancel of the same id belongs to a previous run of the
// job (a re-run keeps the id), since core can only cancel a claim it already
// committed.
func trackClaimedJobs(jobs []*pb.Job, claimedAt time.Time) map[string]*jobStart {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	tracked := make(map[string]*jobStart, len(jobs))
	for _, job := range jobs {
		id := job.GetId()
		s := &jobStart{}
		if early, ok := earlyCancels[id]; ok {
			delete(earlyCancels, id)
			if early.at.After(claimedAt) {
				s.cancel(early.reason)
			}
		}
		starting[id] = s
		tracked[id] = s
	}
	return tracked
}

// untrackClaimedJob drops a claimed job's start entry, unless a later claim of
// the same id replaced it.
func untrackClaimedJob(id string, s *jobStart) {
	bridgeMu.Lock()
	if starting[id] == s {
		delete(starting, id)
	}
	bridgeMu.Unlock()
}

// beginJobStart opens the start phase of a job: the returned context ends when
// core cancels the job, with a *jobCancelledError cause. done ends the phase.
func beginJobStart(ctx context.Context, id string) (startCtx context.Context, s *jobStart, done func()) {
	startCtx, stop := context.WithCancelCause(ctx)
	bridgeMu.Lock()
	s, ok := starting[id]
	if !ok {
		s = &jobStart{}
		starting[id] = s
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
	bridge[execID] = entry
	return "", false
}

// cancelJob routes core's cancel of a job to wherever the job is on this
// worker. It returns the running executions the caller must stop; each is
// returned once, so a repeated cancel never stops a container twice.
func cancelJob(jobID, reason string, now time.Time) []string {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	known := false
	var execs []string
	for execID, entry := range bridge {
		if entry == nil || entry.jobID != jobID {
			continue
		}
		known = true
		if !entry.cancelling {
			entry.cancelling = true
			execs = append(execs, execID)
		}
	}
	if s, ok := starting[jobID]; ok {
		known = true
		s.cancel(reason)
	}
	if !known {
		rememberEarlyCancel(jobID, reason, now)
	}
	return execs
}

// rememberEarlyCancel keeps a cancel for a job not seen yet. Expired entries
// go first; at the cap the oldest one makes room.
func rememberEarlyCancel(jobID, reason string, now time.Time) {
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
	earlyCancels[jobID] = earlyCancel{at: now, reason: reason}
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
		if err := mgr.Kill(cleanupCtx, execID); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to stop execution %s", jobID, execID), err)
		}
		cancelCleanup()
	}
	if proxy != nil {
		proxy.OnConnectorDown(execID)
	}
}

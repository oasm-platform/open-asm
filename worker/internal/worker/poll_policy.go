package worker

import "time"

const (
	// pollIdleBackoff is the starting wait between empty polls.
	pollIdleBackoff = time.Second
	// pollMaxBackoff caps the idle backoff. It is only the fallback: core-api
	// hints new jobs over the worker stream, so an idle worker claims them
	// right away instead of polling for them.
	pollMaxBackoff = 30 * time.Second
	// pollRefillDelay is the short wait before refilling freed slots while jobs
	// are flowing.
	pollRefillDelay = 100 * time.Millisecond
	// pollBusyDelay is the retry delay when there is no room for another job.
	pollBusyDelay = 200 * time.Millisecond
)

// pollPolicy owns the adaptive cadence of the job poller.
//
// The poller must fill ALL free concurrency slots each cycle: dispatching a
// single job per backoff tick left the configured concurrency mostly idle while
// jobs sat pending in the registry (short jobs finishing in ~1s ran ~1–2
// concurrent out of 12). A cycle now makes ONE batched claim sized to the free
// slots, so the same "fill everything" behaviour costs a single round-trip.
// While jobs are flowing the policy polls again quickly to refill freed slots;
// once polls come back empty it backs off so an idle worker does not hammer
// Core.
type pollPolicy struct {
	backoff time.Duration
}

func newPollPolicy() *pollPolicy {
	return &pollPolicy{backoff: pollIdleBackoff}
}

// feedback records whether a just-finished poll found a job.
func (p *pollPolicy) feedback(foundJob bool) {
	if foundJob {
		p.backoff = pollIdleBackoff
		return
	}
	p.backoff *= 2
	if p.backoff > pollMaxBackoff {
		p.backoff = pollMaxBackoff
	}
}

// flowing reports whether jobs were recently found, i.e. the poller should fill
// every free slot rather than probing with a single dispatch.
func (p *pollPolicy) flowing() bool {
	return p.backoff <= pollIdleBackoff
}

// nextDelay returns how long to wait after a claim that started `dispatched`
// jobs. The caller only claims with a free slot, so zero means the queue had
// nothing for this worker (or the claim failed): back off.
func (p *pollPolicy) nextDelay(dispatched int) time.Duration {
	if dispatched == 0 {
		p.feedback(false)
		return p.backoff
	}
	// Known now, not only once the jobs have started: that may take an image pull.
	p.feedback(true)
	return pollRefillDelay
}

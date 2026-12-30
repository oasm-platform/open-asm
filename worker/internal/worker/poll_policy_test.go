package worker

import (
	"testing"
	"time"
)

func TestPollPolicy_FlowFillsAllSlots(t *testing.T) {
	p := newPollPolicy()

	if !p.flowing() {
		t.Fatal("a fresh policy must be flowing so a backlog is drained at full concurrency")
	}
	if got := p.nextDelay(3); got != pollRefillDelay {
		t.Fatalf("flowing nextDelay = %v, want %v (refill freed slots quickly)", got, pollRefillDelay)
	}
}

func TestPollPolicy_EmptyPollsBackOff(t *testing.T) {
	p := newPollPolicy()
	p.feedback(false)

	if p.flowing() {
		t.Fatal("an empty poll must stop the policy from flowing")
	}
	// The jobs of the claim may take long to report back (an image pull).
	if got := p.nextDelay(1); got != pollRefillDelay || !p.flowing() {
		t.Fatalf("nextDelay after a claim that found jobs = %v, want %v", got, pollRefillDelay)
	}

	for range 10 {
		p.feedback(false)
	}
	if p.backoff != pollMaxBackoff {
		t.Fatalf("backoff must cap at %v, got %v", pollMaxBackoff, p.backoff)
	}
}

func TestPollPolicy_JobResetsBackoff(t *testing.T) {
	p := newPollPolicy()
	p.feedback(false)
	p.feedback(false)
	if p.backoff == pollIdleBackoff {
		t.Fatal("precondition: backoff should have grown")
	}

	p.feedback(true)
	if p.backoff != pollIdleBackoff {
		t.Fatalf("finding a job must reset backoff to %v, got %v", pollIdleBackoff, p.backoff)
	}
	if !p.flowing() {
		t.Fatal("finding a job must resume flowing")
	}
}

func TestPollPolicy_EmptyClaimBacksOff(t *testing.T) {
	// An empty claim used to come back as the 200ms "slots busy" delay, so an
	// idle worker hit NextBatch ~5x/s forever.
	p := newPollPolicy()
	prev := time.Duration(0)
	for i := 0; i < 10; i++ {
		got := p.nextDelay(0)
		if got < prev || got <= pollBusyDelay {
			t.Fatalf("empty claim %d: nextDelay = %v, want a growing backoff (prev %v)", i, got, prev)
		}
		prev = got
	}
	if prev != pollMaxBackoff {
		t.Fatalf("repeated empty claims must settle at %v, got %v", pollMaxBackoff, prev)
	}
}

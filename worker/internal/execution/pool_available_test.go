package execution

import (
	"errors"
	"testing"
	"time"
)

func TestPoolAvailable(t *testing.T) {
	const gib = 1 << 30
	p := NewPoolManager(time.Minute, 1, 1)
	p.SetResourceBudget(4000, 8*gib) // room for 8 default jobs by CPU, 16 by memory

	want := func(claimed, n int, why string) {
		t.Helper()
		if got := p.Available(claimed); got != n {
			t.Errorf("%s: Available(%d) = %d, want %d", why, claimed, got, n)
		}
	}
	want(0, 8, "idle")
	want(3, 5, "claimed jobs without a container are counted")

	// Its real, larger request replaces the estimate once a job is admitted.
	if err := p.reserveReplica("e1", "nuclei", 500, 6*gib); err != nil {
		t.Fatal(err)
	}
	want(1, 4, "memory left for four")
	p.Add(poolEntry{ID: "c1", PoolKey: "nuclei", ExecID: "e1", State: PoolStateBusy, CPURequestMillis: 500, MemRequestBytes: 6 * gib})
	p.ReleaseReplica("e1")
	want(1, 4, "same with the container up")
	want(3, 2, "two more claimed ones wait")

	// An agent job uses the budget but none of the claimed jobs.
	if err := p.reserveReplica("a1", "nuclei"+agentPoolSuffix, 500, gib); err != nil {
		t.Fatal(err)
	}
	want(1, 2, "agent job takes its share")
	p.ReleaseReplica("a1")

	p.ReleaseToIdle("e1")
	want(0, 8, "an idle container holds nothing")
	want(20, 0, "never negative")
}

// Jobs of one image run one at a time by default: a large node must not claim
// a whole backlog that other workers could run.
func TestPoolAvailableBoundsWaitingJobs(t *testing.T) {
	p := NewPoolManager(time.Minute, 1, 1)
	p.SetResourceBudget(51200, 200<<30)
	if got := p.Available(0); got != maxWaitingJobs {
		t.Errorf("idle large node: Available = %d, want %d", got, maxWaitingJobs)
	}
	p.Add(poolEntry{ID: "c1", PoolKey: "nuclei", ExecID: "e1", State: PoolStateBusy, CPURequestMillis: 500, MemRequestBytes: 1 << 30})
	if got := p.Available(maxWaitingJobs); got != 1 {
		t.Errorf("one job started: Available = %d, want 1", got)
	}
}

// A job larger than the budget runs alone rather than never.
func TestPoolAdmitsAnOversizedJobAlone(t *testing.T) {
	p := NewPoolManager(time.Minute, 2, 1)
	p.SetResourceBudget(800, 1<<30)
	if err := p.reserveReplica("e1", "nuclei", 500, 4<<30); err != nil {
		t.Fatalf("empty node: %v", err)
	}
	if err := p.reserveReplica("e2", "httpx", 100, 1<<20); !errors.Is(err, ErrNodeBudgetExhausted) {
		t.Fatalf("next to it: %v", err)
	}
	p.ReleaseReplica("e1")
	if err := p.reserveReplica("e2", "httpx", 100, 1<<20); err != nil {
		t.Fatal(err)
	}
	if err := p.reserveReplica("e1", "nuclei", 500, 4<<30); !errors.Is(err, ErrNodeBudgetExhausted) {
		t.Fatalf("next to a small one: %v", err)
	}
}

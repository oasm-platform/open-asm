package execution

import (
	"testing"
	"time"
)

// PoolManager is pure in-memory state; tests drive it with a fake clock so the
// 60s idle expiry is deterministic instead of sleeping.

func newPoolForTest(t *testing.T, now time.Time) (*PoolManager, time.Time) {
	t.Helper()
	p := NewPoolManager(ConnectorIdleTimeout, 3, 1)
	p.now = func() time.Time { return now }
	return p, now
}

func idleEntry(cid, key string, lastUsed time.Time) poolEntry {
	// poolEntry construction: containers are recorded via Add after creation.
	return poolEntry{
		ID:         cid,
		Image:      key,
		PoolKey:    key,
		State:      PoolStateIdle,
		LastUsedAt: lastUsed,
	}
}

func TestPoolAcquireHandlePreservesContainerName(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(poolEntry{
		ID:         "c1",
		Name:       "oasm-nuclei-abc123",
		Image:      "nuclei",
		PoolKey:    "nuclei",
		State:      PoolStateIdle,
		LastUsedAt: now,
	})

	handle, ok := p.AcquireHandle("exec-1", "nuclei", "", "", true)
	if !ok {
		t.Fatal("AcquireHandle must hit an idle container with a matching pool key")
	}
	if handle.Name != "oasm-nuclei-abc123" {
		t.Fatalf("AcquireHandle returned name %q, want %q", handle.Name, "oasm-nuclei-abc123")
	}
}

func TestPoolAcquireIdleContainerMarksBusy(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now))

	cid, ok := p.Acquire("exec-1", "nuclei")
	if !ok {
		t.Fatal("Acquire must hit an idle container with a matching pool key")
	}
	if cid != "c1" {
		t.Fatalf("Acquire returned %q, want c1", cid)
	}
	if p.IsIdle("exec-1") {
		t.Fatal("acquired container must not be idle")
	}
}

func TestPoolAcquireMissingKeyMisses(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now))

	if _, ok := p.Acquire("exec-1", "nessus"); ok {
		t.Fatal("Acquire must miss when no idle container has the key")
	}
}

func TestPoolAcquireSkipsBusyContainer(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now))
	p.Acquire("exec-1", "nuclei")

	cid, ok := p.Acquire("exec-2", "nuclei")
	if ok {
		t.Fatalf("Acquire must not reuse a busy container (MaxJobsPerContainer=1), got %q", cid)
	}
}

func TestPoolReleaseToIdleReusesSameContainer(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now))
	cid, _ := p.Acquire("exec-1", "nuclei")

	p.ReleaseToIdle("exec-1")
	if !p.IsIdle("exec-1") {
		t.Fatal("ReleaseToIdle must return the container to idle")
	}

	cid2, ok := p.Acquire("exec-2", "nuclei")
	if !ok {
		t.Fatal("released container must be acquirable by the next execution")
	}
	if cid2 != cid {
		t.Fatalf("second acquire got %q, want same container %q", cid2, cid)
	}
}

func TestPoolSweepCollectsExpiredIdleOnly(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	// Acquire pops the OLDEST idle container first — add the one that must
	// end up busy FIRST so it is the one acquired.
	p.Add(idleEntry("busy", "nuclei", now.Add(-2*ConnectorIdleTimeout)))
	p.Add(idleEntry("fresh", "nuclei", now.Add(-10*time.Second)))
	p.Add(idleEntry("stale", "nuclei", now.Add(-2*ConnectorIdleTimeout)))
	p.Acquire("exec-busy", "nuclei") // busy container must survive the sweep

	expired := p.Sweep(now)
	found := map[string]bool{}
	for _, e := range expired {
		found[e.ID] = true
	}
	if !found["stale"] {
		t.Fatal("Sweep must evict an idle container past the idle timeout")
	}
	if found["fresh"] {
		t.Fatal("Sweep must keep an idle container within the idle timeout")
	}
	if found["busy"] {
		t.Fatal("Sweep must never evict a busy container")
	}
}

func TestPoolSweepFiresExactlyAtTimeout(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now.Add(-ConnectorIdleTimeout)))

	expired := p.Sweep(now)
	if len(expired) != 1 {
		t.Fatalf("idle exactly at the timeout must be evicted, got %d", len(expired))
	}
}

func TestPoolEvictRemovesContainer(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now))
	p.Acquire("exec-1", "nuclei")

	p.Evict("exec-1")
	if _, ok := p.Acquire("exec-2", "nuclei"); ok {
		t.Fatal("evicted container must not be acquirable")
	}
}

func TestPoolBusyCountTracksPerKey(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(idleEntry("c1", "nuclei", now))
	p.Add(idleEntry("c2", "nuclei", now))
	p.Add(idleEntry("c3", "nessus", now))
	p.Acquire("exec-1", "nuclei")

	if got := p.busyCount("nuclei"); got != 1 {
		t.Fatalf("busyCount(nuclei) = %d, want 1", got)
	}
}

// The owner map must not grow without bound: when a released container is
// re-acquired by a new execution, the previous owner's mapping is stale (the
// container no longer backs exec-1) and must be deleted.
func TestPoolAcquireReplacesStaleOwnerMapping(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	// Created busy under exec-1 (owner[exec-1]=c1), then released to idle.
	p.Add(poolEntry{ID: "c1", Image: "nuclei", PoolKey: "nuclei", State: PoolStateBusy, ExecID: "exec-1", LastUsedAt: now})
	p.ReleaseToIdle("exec-1")

	if _, ok := p.Acquire("exec-2", "nuclei"); !ok {
		t.Fatal("Acquire must hit the released container")
	}
	if _, ok := p.owner["exec-1"]; ok {
		t.Fatal("stale owner mapping exec-1 must be deleted when the container is re-acquired (owner map leak)")
	}
	if p.owner["exec-2"] != "c1" {
		t.Fatalf("owner[exec-2] = %q, want c1", p.owner["exec-2"])
	}
}

// Sweeping an expired idle container must also drop the owner mapping of the
// execution that last used it — otherwise owner entries for drained
// executions survive until process exit.
func TestPoolSweepClearsOwnerMappingOfExpiredIdle(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(poolEntry{ID: "c1", Image: "nuclei", PoolKey: "nuclei", State: PoolStateBusy, ExecID: "exec-1", LastUsedAt: now})
	p.ReleaseToIdle("exec-1")

	expired := p.Sweep(now.Add(2 * ConnectorIdleTimeout))
	if len(expired) != 1 || expired[0].ID != "c1" {
		t.Fatalf("expired idle container must be swept, got %v", expired)
	}
	if len(p.owner) != 0 {
		t.Fatalf("owner map must be empty after the container is swept, got %v", p.owner)
	}
}

// A queued job tells a draining pool from a wedged one by FreedSlots: only a
// busy slot being released or evicted counts, per key and node-wide (#717).
func TestPoolFreedSlotsCountsOnlyFreedBusySlots(t *testing.T) {
	p, now := newPoolForTest(t, time.Unix(1_000, 0))
	p.Add(idleEntry("c1", "nuclei", now))
	p.Add(idleEntry("c2", "nmap", now))

	if _, ok := p.Acquire("exec-1", "nuclei"); !ok {
		t.Fatal("acquire c1")
	}
	p.ReleaseToIdle("exec-1")
	p.ReleaseToIdle("exec-1") // already idle: no second free
	if img, node := p.FreedSlots("NUCLEI"); img != 1 || node != 1 {
		t.Fatalf("after release: image=%d node=%d, want 1/1", img, node)
	}

	if _, ok := p.Acquire("exec-2", "nmap"); !ok {
		t.Fatal("acquire c2")
	}
	p.Evict("exec-2") // busy evict frees a slot of another image
	if img, node := p.FreedSlots("nuclei"); img != 1 || node != 2 {
		t.Fatalf("after nmap evict: image=%d node=%d, want 1/2", img, node)
	}

	p.Evict("exec-1") // c1 is idle: evicting it frees no busy slot
	if img, node := p.FreedSlots("nuclei"); img != 1 || node != 2 {
		t.Fatalf("after idle evict: image=%d node=%d, want 1/2", img, node)
	}
}

// An idle container past MaxPooledContainerAge retires on the next sweep
// even though it never sat idle past the idle timeout — bounding the
// retained creator token (the egress proxy credential) riding with it.
func TestPoolSweepRetiresAgedIdleContainer(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	// Busy for hours (LastUsedAt fresh), created past the max age.
	p.Add(poolEntry{ID: "aged", Image: "nuclei", PoolKey: "nuclei", State: PoolStateBusy, ExecID: "exec-aged", CreatedAt: now.Add(-MaxPooledContainerAge - time.Minute), LastUsedAt: now})
	p.ReleaseToIdle("exec-aged")

	expired := p.Sweep(now)
	if len(expired) != 1 || expired[0].ID != "aged" {
		t.Fatalf("aged idle container must be retired, got %v", expired)
	}
}

// A young container that never sat idle is kept even when MaxPooledContainerAge
// passes mid-execution: busy entries are never collected.
func TestPoolSweepKeepsBusyAgedContainer(t *testing.T) {
	now := time.Now()
	p, _ := newPoolForTest(t, now)
	p.Add(poolEntry{ID: "busy", Image: "nuclei", PoolKey: "nuclei", State: PoolStateBusy, ExecID: "exec-busy", CreatedAt: now.Add(-MaxPooledContainerAge - time.Hour), LastUsedAt: now})

	if expired := p.Sweep(now); len(expired) != 0 {
		t.Fatalf("busy container must survive the sweep, got %v", expired)
	}
}

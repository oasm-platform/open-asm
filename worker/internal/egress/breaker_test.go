package egress

import (
	"strconv"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

func TestBreakerOpensAfterThreeFailures(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	b := newBreaker(clk.now)
	for i := range breakerThreshold - 1 {
		b.failure("ws/p1")
		if !b.openUntil("ws/p1").IsZero() {
			t.Fatalf("open after %d failures", i+1)
		}
	}
	b.failure("ws/p1")
	if got := b.openUntil("ws/p1"); !got.Equal(clk.t.Add(30 * time.Second)) {
		t.Fatalf("openUntil = %v, want now+30s", got)
	}
	if !b.openUntil("ws/p2").IsZero() || !b.openUntil("other/p1").IsZero() {
		t.Fatal("breaker must be per workspace and proxy")
	}

	clk.t = clk.t.Add(30 * time.Second)
	if !b.openUntil("ws/p1").IsZero() {
		t.Fatal("breaker must close after 30s")
	}
	// The probe after expiry fails: open again at once.
	b.failure("ws/p1")
	if b.openUntil("ws/p1").IsZero() {
		t.Fatal("a failed probe must reopen the breaker")
	}
}

func TestBreakerSuccessResets(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	b := newBreaker(clk.now)
	b.failure("ws/p1")
	b.failure("ws/p1")
	b.success("ws/p1")
	b.failure("ws/p1")
	b.failure("ws/p1")
	if !b.openUntil("ws/p1").IsZero() {
		t.Fatal("failures must be consecutive")
	}
}

func TestBreakerBounded(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	b := newBreaker(clk.now)
	for i := range breakerMaxEntries {
		if i == 1 {
			clk.t = clk.t.Add(time.Second)
		}
		b.failure("ws/" + strconv.Itoa(i))
	}
	// Entry 0 is the oldest; none has expired yet.
	b.failure("ws/new")
	if len(b.m) != breakerMaxEntries {
		t.Fatalf("len = %d, want %d", len(b.m), breakerMaxEntries)
	}
	if _, ok := b.m["ws/0"]; ok {
		t.Fatal("the oldest entry must be evicted when none expired")
	}

	// Once entries expire they all go first.
	clk.t = clk.t.Add(time.Minute)
	b.failure("ws/newer")
	if len(b.m) != 1 {
		t.Fatalf("expired entries must be evicted first, len = %d", len(b.m))
	}
}

func TestBreakerKeepsOpenEntryOverExpired(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	b := newBreaker(clk.now)
	for range breakerThreshold {
		b.failure("ws/open")
	}
	for i := range breakerMaxEntries - 1 {
		b.failure("ws/" + strconv.Itoa(i))
	}
	clk.t = clk.t.Add(29 * time.Second)
	for range breakerThreshold {
		b.failure("ws/open")
	}
	clk.t = clk.t.Add(2 * time.Second)
	b.failure("ws/new")
	if b.openUntil("ws/open").IsZero() {
		t.Fatal("an open breaker must survive eviction of expired entries")
	}
}

package egress

import (
	"sync"
	"time"
)

const (
	breakerThreshold  = 3 // consecutive proxy-level failures that open a breaker
	breakerOpenFor    = 30 * time.Second
	breakerMaxEntries = 10_000
)

// breaker tracks consecutive proxy-level failures per upstream proxy, keyed
// WorkspaceID+"/"+proxy ID, so a dead proxy stops costing every connection
// an attempt timeout. Once open, the first attempt after it expires is a
// probe: one more failure reopens it, a success forgets the proxy.
type breaker struct {
	mu  sync.Mutex
	now func() time.Time
	m   map[string]*breakerEntry
}

type breakerEntry struct {
	fails     int
	openUntil time.Time
	touched   time.Time
}

func newBreaker(now func() time.Time) *breaker {
	return &breaker{now: now, m: map[string]*breakerEntry{}}
}

// openUntil returns when key's breaker closes, or the zero time if it is closed.
func (b *breaker) openUntil(key string) time.Time {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.m[key]
	if e == nil || !b.now().Before(e.openUntil) {
		return time.Time{}
	}
	return e.openUntil
}

func (b *breaker) failure(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	e := b.m[key]
	if e == nil {
		if len(b.m) >= breakerMaxEntries {
			b.evict(now)
		}
		e = &breakerEntry{}
		b.m[key] = e
	}
	e.fails++
	e.touched = now
	if e.fails >= breakerThreshold {
		e.openUntil = now.Add(breakerOpenFor)
	}
}

func (b *breaker) success(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.m, key)
}

// evict frees one slot at least: every expired entry (closed and untouched
// for breakerOpenFor), else the least recently touched one.
func (b *breaker) evict(now time.Time) {
	var oldestKey string
	var oldest time.Time
	for k, e := range b.m {
		if !now.Before(e.openUntil) && now.Sub(e.touched) >= breakerOpenFor {
			delete(b.m, k)
			continue
		}
		if oldestKey == "" || e.touched.Before(oldest) {
			oldestKey, oldest = k, e.touched
		}
	}
	if len(b.m) >= breakerMaxEntries {
		delete(b.m, oldestKey)
	}
}

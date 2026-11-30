package egress

import (
	"strings"
	"sync"
	"time"
)

const (
	passthroughTTL = time.Hour
	// Bounds memory against a run that makes many hosts fail on purpose; a
	// flat reset only costs one more failed handshake per host.
	passthroughMax = 10000
)

// passthroughSet remembers, per session, the host:port targets whose clients
// refused the interception certificate (pinning, own trust store), so the
// next connection is tunnelled untouched instead of failing again. Keying by
// session keeps one run from turning decryption off for every other session
// on the worker.
type passthroughSet struct {
	now  func() time.Time
	logf func(format string, args ...any)

	mu    sync.Mutex
	until map[string]time.Time
}

func newPassthroughSet(now func() time.Time, logf func(format string, args ...any)) *passthroughSet {
	return &passthroughSet{now: now, logf: logf, until: make(map[string]time.Time)}
}

func passthroughKey(session, hostport string) string {
	return session + "|" + strings.ToLower(hostport)
}

func (s *passthroughSet) add(session, hostport string) {
	hostport = strings.ToLower(hostport)
	s.mu.Lock()
	if len(s.until) >= passthroughMax {
		clear(s.until)
	}
	s.until[passthroughKey(session, hostport)] = s.now().Add(passthroughTTL)
	s.mu.Unlock()
	// Operators must be able to see why a host stopped being decrypted.
	s.logf("egress tls passthrough host=%s reason=client-rejected ttl=1h", hostport)
}

func (s *passthroughSet) has(session, hostport string) bool {
	key := passthroughKey(session, hostport)
	s.mu.Lock()
	defer s.mu.Unlock()
	until, ok := s.until[key]
	if ok && !s.now().Before(until) {
		delete(s.until, key)
		return false
	}
	return ok
}

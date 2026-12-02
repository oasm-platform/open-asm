package egress

import (
	"net"
	"strconv"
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

// passthroughSet remembers, for the whole worker, the host:port targets whose
// clients refused the interception certificate (pinning, own trust store), so
// later connections are tunnelled untouched instead of failing again. It is
// not keyed by session: core-api opens a session per command, so a per-session
// entry would make such a tool fail its first connection on every command.
// Proxied commands only run on a workspace worker, so the set never spans
// workspaces, and an entry only falls back to the plain tunnel.
type passthroughSet struct {
	now  func() time.Time
	logf func(format string, args ...any)

	mu    sync.Mutex
	until map[string]time.Time
}

func newPassthroughSet(now func() time.Time, logf func(format string, args ...any)) *passthroughSet {
	return &passthroughSet{now: now, logf: logf, until: make(map[string]time.Time)}
}

// passthroughKey normalizes the CONNECT target: the raw text is unbounded
// and has many spellings of one target (case, a trailing dot, a zero-padded
// port). ok is false for a host no DNS name or IP literal can match.
func passthroughKey(host, port string) (string, bool) {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || len(host) > 253 {
		return "", false
	}
	return net.JoinHostPort(host, strconv.FormatUint(n, 10)), true
}

func (s *passthroughSet) add(host, port string) {
	key, ok := passthroughKey(host, port)
	if !ok {
		return
	}
	now := s.now()
	s.mu.Lock()
	if _, ok := s.until[key]; !ok && len(s.until) >= passthroughMax {
		// Rare (one per refused certificate), so a scan is cheap enough.
		for k, until := range s.until {
			if !now.Before(until) {
				delete(s.until, k)
			}
		}
		if len(s.until) >= passthroughMax {
			clear(s.until)
		}
	}
	s.until[key] = now.Add(passthroughTTL)
	s.mu.Unlock()
	// Operators must be able to see why a host stopped being decrypted.
	s.logf("egress tls passthrough host=%s reason=client-rejected ttl=1h", key)
}

func (s *passthroughSet) has(host, port string) bool {
	key, ok := passthroughKey(host, port)
	if !ok {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	until, ok := s.until[key]
	if ok && !s.now().Before(until) {
		delete(s.until, key)
		return false
	}
	return ok
}

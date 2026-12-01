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
	// Keeps one session from filling the set and so flushing every other
	// session's entries; a real command never meets this many pinned hosts.
	passthroughPerSession = 256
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

// passthroughKey normalizes the CONNECT target: the raw text is unbounded
// and has many spellings of one target (case, a trailing dot, a zero-padded
// port). ok is false for a host no DNS name or IP literal can match.
func passthroughKey(session, host, port string) (key, hostport string, ok bool) {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || len(host) > 253 {
		return "", "", false
	}
	hostport = net.JoinHostPort(host, strconv.FormatUint(n, 10))
	return session + "|" + hostport, hostport, true
}

func (s *passthroughSet) add(session, host, port string) {
	key, hostport, ok := passthroughKey(session, host, port)
	if !ok {
		return
	}
	now := s.now()
	s.mu.Lock()
	if _, ok := s.until[key]; !ok {
		// Rare (one per refused certificate), so a scan is cheap enough.
		own := 0
		for k, until := range s.until {
			if !now.Before(until) {
				delete(s.until, k)
			} else if strings.HasPrefix(k, session+"|") {
				own++
			}
		}
		if own >= passthroughPerSession {
			s.mu.Unlock()
			return
		}
		if len(s.until) >= passthroughMax {
			clear(s.until)
		}
	}
	s.until[key] = now.Add(passthroughTTL)
	s.mu.Unlock()
	// Operators must be able to see why a host stopped being decrypted.
	s.logf("egress tls passthrough host=%s reason=client-rejected ttl=1h", hostport)
}

func (s *passthroughSet) has(session, host, port string) bool {
	key, _, ok := passthroughKey(session, host, port)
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

package worker

import (
	"math/rand/v2"
	"time"
)

const (
	streamRetryBase = time.Second
	streamRetryMax  = 30 * time.Second
	// streamStableAfter is how long a stream must have been up for the next
	// subscribe to be quick again. CONNECTED alone does not count: core sends
	// it before anything that could end the stream right after.
	streamStableAfter = 5 * time.Second
)

// streamBackoff spaces the subscribes of a stream, however it ended.
type streamBackoff struct{ limit time.Duration }

// next returns how long to wait after a stream that was up for uptime (0 when
// it never opened). The jitter keeps workers from returning in step after a
// core restart.
func (b *streamBackoff) next(uptime time.Duration) time.Duration {
	if b.limit == 0 || uptime >= streamStableAfter {
		b.limit = streamRetryBase
	} else {
		b.limit = min(2*b.limit, streamRetryMax)
	}
	return b.limit/2 + rand.N(b.limit/2)
}

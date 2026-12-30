package worker

import (
	"context"
	"fmt"
	"math/rand/v2"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Result delivery timing; variables so tests can shorten them.
var (
	resultRetryBase = time.Second
	resultRetryMax  = 15 * time.Second
	// resultAttemptTimeout covers a result of the maximum size (64 MiB) on a
	// slow link.
	resultAttemptTimeout = 2 * time.Minute
	// resultRetryBudget bounds the retries while core answers with an error,
	// counted from the last attempt that found it unreachable.
	// An unreachable core is not bounded: the worker can claim nothing else
	// until it is back.
	resultRetryBudget = 10 * time.Minute
	// resultShutdownGrace is how long a delivery goes on once the worker stops.
	resultShutdownGrace = 4 * time.Second
)

// deliverResult hands a job's outcome to core, again and again until core has
// it or never will. The caller keeps the job's concurrency slot meanwhile: that
// bounds the memory of waiting results, and keeps the job in the running list a
// rejoin reports, so core does not start it over.
func deliverResult(ctx context.Context, log *TuiLogger, jobID string, send func(context.Context) error) error {
	dctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	grace := resultShutdownGrace
	defer context.AfterFunc(ctx, func() { time.AfterFunc(grace, cancel) })()

	start, delay := time.Now(), resultRetryBase
	for attempt := 1; ; attempt++ {
		attemptCtx, done := context.WithTimeout(dctx, resultAttemptTimeout)
		err := send(attemptCtx)
		done()
		if err == nil {
			if attempt > 1 {
				log.Success("[%s] core accepted the result after %d attempts", jobID, attempt)
			}
			return nil
		}
		unreachable, retryable := classifySubmitError(err)
		if unreachable {
			start = time.Now()
		}
		if !retryable || dctx.Err() != nil || time.Since(start) > resultRetryBudget {
			return err
		}
		if attempt == 1 {
			log.Warning("[%s] core did not take the result, trying again until it does: %v", jobID, err)
		}
		// Half of the delay is random, so waiting results do not all hit a core
		// that just came back at once.
		select {
		case <-dctx.Done():
			return err
		case <-time.After(delay/2 + rand.N(delay/2+1)):
		}
		delay = min(delay*2, resultRetryMax)
	}
}

// classifySubmitError tells a passing failure from a final one. An error
// without a gRPC status is core's own refusal of the result.
func classifySubmitError(err error) (unreachable, retryable bool) {
	st, ok := status.FromError(err)
	if !ok {
		return false, false
	}
	switch st.Code() {
	case codes.Unavailable, codes.DeadlineExceeded: // the network may swallow the packets
		return true, true
	case codes.InvalidArgument, codes.NotFound, codes.AlreadyExists, codes.PermissionDenied,
		codes.FailedPrecondition, codes.OutOfRange, codes.Unimplemented,
		codes.ResourceExhausted: // the message is over the size limit
		return false, false
	default:
		// Unauthenticated too: the token changes when the worker rejoins.
		return false, true
	}
}

// deliveryFailure is the job error shown on this worker when core never took
// the result.
func deliveryFailure(err error) string {
	return fmt.Sprintf("core did not accept the result: %v", err)
}

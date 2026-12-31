package execution

import (
	"time"

	"oasm-worker/internal/runtime"
)

// JobSpec is a single-source alias to runtime.JobSpec (Tool, Image, Version, Inputs, Limits, TraceID).
// Image is REQUIRED via Core ConnectorRegistry (1.5); Worker never resolves manifest itself.
type JobSpec = runtime.JobSpec
type Handle = runtime.Handle

// ErrUpstreamUnroutable re-exports the runtime's refusal to create a
// container that could go around its upstream route.
var ErrUpstreamUnroutable = runtime.ErrUpstreamUnroutable

type State string

const (
	StateRunning   State = "running"
	StateCancelled State = "cancelled"
	StateDone      State = "done"
)

// Execution is per-execution state tracked by Manager.
type Execution struct {
	ID             string
	Spec           JobSpec
	State          State
	Handle         Handle
	CreatedAt      time.Time
	StartedAt      time.Time
	StateChangedAt time.Time
	// timeout cancels the execution at its time limit; nil without one.
	timeout *time.Timer
	// deadline is when timeout fires. Guarded by Manager.mu.
	deadline time.Time
}

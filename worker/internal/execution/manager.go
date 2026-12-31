package execution

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"

	"oasm-worker/internal/resource"
	"oasm-worker/internal/runtime"
)

// Resource limit keys inside JobSpec.Limits — the scheduling context
// (core-api) speaks cpu/memory/timeoutSeconds per the connector manifest;
// parsing rules live in internal/resource.
const (
	JobCPUKey    = "cpu"
	JobMemoryKey = "memory"
)

// Fallback per-container admission requests when a job carries no explicit
// limits. Connector jobs always carry the manifest resourceDefaults, so this is
// only a safety net; the values mirror the manifest's DEFAULT_RESOURCE_DEFAULTS.
const (
	defaultCPURequestMillis = 500
	defaultMemRequestBytes  = 512 << 20
)

// Logger receives error notifications from Manager when background
// container-engine operations fail. TuiLogger (worker package) satisfies it.
// A nil logger disables reporting.
type Logger interface {
	Info(msg string, args ...any)
	Error(msg string, args ...any)
	ErrorE(msg string, err error)
}

// Manager tracks concurrent executions with a state machine.
// It replaces the legacy exec.Command sh -c path with isolated executions.
// Phase 2 warm pool: when a PoolManager is wired (node mode, pool_enabled),
// executions acquire+release idle containers of the same image instead of the
// legacy 1-container-per-execution model. Pool nil = legacy 1:1 unchanged.
type Manager struct {
	mu             sync.Mutex
	rt             runtime.ExecutionRuntime
	maxConcurrency int
	execs          map[string]*Execution
	nextID         int
	logger         Logger

	// pool is the warm-container pool; nil keeps the legacy 1:1 model.
	pool *PoolManager
	// binder releases the proxy's execID→container routing when an execution
	// ends (structural connector.StreamBinder; nil = no proxy wiring).
	binder streamBinder
	// evictor removes a dead container from the proxy (structural
	// connector.Evictor; nil = no proxy wiring).
	evictor containerEvictor

	// tokenMu guards tokens: per-execution single-use connector auth tokens
	// (one token = one execution). They are minted before container creation
	// and deleted on Release/Cancel (single-use lifecycle). Notably separate
	// from mu: RegisterToken is read concurrently by the connector server's
	// Register handshake goroutines.
	tokenMu sync.RWMutex
	tokens  map[string]string
	// noConnector marks executions whose container never registers on the
	// connector gateway (JobSpec.NoConnector). Guarded by tokenMu.
	noConnector map[string]struct{}

	// pending holds the IDs of Submits holding a reserved maxConcurrency slot
	// whose execution is not yet in execs: with the lock narrowed (rt.Create/
	// Start run WITHOUT mu), the slot must be reserved when the spec is built —
	// len(execs) alone would let concurrent Submits overshoot the cap during
	// a slow image pull. IDs, not a count: gcEgressTokens must keep their
	// tokens and routes, which the container already carries. Guarded by mu.
	pending map[string]struct{}

	// routeMu guards routes (routes.go). Lock order: mu before routeMu;
	// RouteFor takes routeMu alone.
	routeMu sync.RWMutex
	routes  map[string]Route

	// onTimeout hears of an execution's time limit just before the cancel.
	onTimeout func(execID string, limit time.Duration)

	// removeMu guards removing (removal.go), keyed by container ID.
	removeMu sync.Mutex
	removing map[string]*removal

	// afterReleaseToIdle is a test seam: it runs in Release right after the
	// container turns idle. Nil outside tests. It runs with mu held, so it
	// must not take mu.
	afterReleaseToIdle func()
}

// streamBinder / containerEvictor are the structural slices of
// connector.StreamBinder / connector.Evictor the Manager consumes. Declared
// locally so the execution package never imports connector.
type streamBinder interface {
	BindExec(execID, containerID string)
	ReleaseExec(execID string)
	// AdoptStream re-owns a pooled container's live stream for the new
	// execution on reuse; errors when the container has no live stream.
	AdoptStream(containerID, newExecID string) error
}

type containerEvictor interface {
	RemoveContainer(containerID string)
}

// NewManager creates a Manager backed by rt with at most maxConcurrency
// concurrent executions (<=0 means unlimited — the worker semaphore is then
// the sole concurrency gate).
func NewManager(rt runtime.ExecutionRuntime, maxConcurrency int) *Manager {
	return &Manager{
		rt:             rt,
		maxConcurrency: maxConcurrency,
		execs:          map[string]*Execution{},
		tokens:         map[string]string{},
		noConnector:    map[string]struct{}{},
		pending:        map[string]struct{}{},
		routes:         map[string]Route{},
		removing:       map[string]*removal{},
	}
}

// SetLogger wires an error logger for background container-engine operations.
// Nil disables logging (safe). Call once at startup, before Submit.
func (m *Manager) SetLogger(l Logger) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.logger = l
}

// SetPool wires the warm-container pool (node mode only). The legacy 1:1
// model (pool nil) keeps every execution on its own container. Call once at
// startup, before Submit.
func (m *Manager) SetPool(p *PoolManager) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pool = p
}

// SetStreamBinder wires the proxy execID→container routing (connector
// package, structural). Nil = no proxy to bind.
func (m *Manager) SetStreamBinder(b streamBinder) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.binder = b
}

// SetEvictor wires proxy container removal for the sweeper (connector
// package, structural). Nil = no proxy to evict.
func (m *Manager) SetEvictor(e containerEvictor) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.evictor = e
}

// SetTimeoutHandler wires a callback for executions that reach their time limit,
// run before they are cancelled. Call once at startup, before Submit.
func (m *Manager) SetTimeoutHandler(fn func(execID string, limit time.Duration)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onTimeout = fn
}

// logError reports a container-engine operation failure via the injected
// Logger. No-op when no logger is set. Never panics.
func (m *Manager) logError(op string, err error) {
	m.mu.Lock()
	l := m.logger
	m.mu.Unlock()
	if l == nil {
		return
	}
	l.ErrorE(op, err)
}

// logInfo reports a lifecycle event via the injected Logger. No-op when no
// logger is set. Never panics. Sensitive values (tokens, keys) are never
// passed through this — callers log flags (token_set=%t), not values.
func (m *Manager) logInfo(msg string, args ...any) {
	m.mu.Lock()
	l := m.logger
	m.mu.Unlock()
	if l == nil {
		return
	}
	l.Info(msg, args...)
}

// poolExhaustedLogInterval rate-limits the per-image "no free slot" report.
const poolExhaustedLogInterval = 30 * time.Second

var (
	poolExhaustedLogMu sync.Mutex
	poolExhaustedLogAt = map[string]time.Time{}
)

// logPoolExhausted reports a full container pool at most once per interval per
// image. Waiting behind a busy replica is expected queueing, and the submit path
// retries every couple of seconds — one line per attempt (measured: 7,000+ lines
// in twenty minutes) drowned the activity feed for no added information.
func (m *Manager) logPoolExhausted(poolKey, line string) {
	poolExhaustedLogMu.Lock()
	now := time.Now()
	last, seen := poolExhaustedLogAt[poolKey]
	if seen && now.Sub(last) < poolExhaustedLogInterval {
		poolExhaustedLogMu.Unlock()
		return
	}
	poolExhaustedLogAt[poolKey] = now
	poolExhaustedLogMu.Unlock()
	m.logInfo("%s", line)
}

// generateExecToken mints the per-execution single-use connector auth token:
// 32 random bytes encoded as 64 hex chars. crypto/rand is used so container
// dial-backs cannot guess or replay another execution's token.
func generateExecToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand only fails when the OS entropy source is broken; falling
		// back to a zero token would silently disable auth, so surface it.
		panic(fmt.Sprintf("crypto/rand failed: %v", err))
	}
	return hex.EncodeToString(b)
}

// ErrMaxConcurrency is Submit's refusal when maxConcurrency executions are
// already tracked: a worker capacity limit, not an image defect.
var ErrMaxConcurrency = errors.New("max concurrency reached")

// ErrNotFound is Cancel/Kill's answer for an execution that already ended,
// usually a cancel that raced normal completion.
var ErrNotFound = errors.New("not found")

// Submit enforces maxConcurrency, calls rt.Create+Start, and tracks the execution.
// Image is required and passed through to the runtime (resolved by Core ConnectorRegistry 1.5).
// If spec.Limits[JobTimeoutSecondsKey] is set (>0), a timer auto-cancels the execution.
// The 1:1 model: exactly one container per execution, never shared.
func (m *Manager) Submit(ctx context.Context, spec JobSpec) (string, error) {
	// Direct egress bypasses the proxy that enforces PublicOnly.
	if spec.PublicOnly && spec.DirectEgress {
		return "", errors.New("execution: public-only egress cannot run with direct egress")
	}
	// Back in the warm pool, a connector job would take the container over.
	if spec.NoConnector && !spec.Exclusive {
		return "", errors.New("execution: a no-connector container must be exclusive")
	}
	m.mu.Lock()
	// maxConcurrency <= 0 means unlimited — worker semaphore is the sole concurrency gate.
	// Admission counts Submits holding a reserved slot too (m.pending): with
	// the lock narrowed, rt.Create runs after mu is released, so a slot must
	// be reserved when the spec is built — len(execs) alone would let a
	// concurrent Submit overshoot the cap during a slow image pull.
	if m.maxConcurrency > 0 && len(m.execs)+len(m.pending) >= m.maxConcurrency {
		m.mu.Unlock()
		return "", ErrMaxConcurrency
	}
	// Timeout contract: the connect deadline must stay below the manifest job
	// timeout, otherwise the connect timer cancels the execution before the
	// configured job timeout can ever apply. Fail fast — no container created.
	if err := ValidateConnectorTimeouts(timeoutSeconds(spec.Limits), ConnectorConnectTimeout); err != nil {
		m.mu.Unlock()
		return "", err
	}
	// Monotonic counter (not len(execs)): Cancel deletes entries, so a size-derived
	// ID collides with and overwrites a still-running execution.
	m.nextID++
	id := fmt.Sprintf("exec-%d", m.nextID)

	// Per-execution single-use connector auth token: minted and registered
	// BEFORE the container is created so a fast connector that dials back
	// immediately finds its token on the Register handshake (no early-connect
	// race). The token is injected into the container via spec.ConnectorToken
	// (WORKER_TOKEN env) and deleted on Release/Cancel.
	token := generateExecToken()
	m.tokenMu.Lock()
	m.tokens[id] = token
	if spec.NoConnector {
		m.noConnector[id] = struct{}{}
	}
	m.tokenMu.Unlock()
	spec.ConnectorToken = token
	// The egress route is registered with the token, for the same reason:
	// the container's first proxied connection must already find it.
	m.setRoute(id, spec)
	// routes is the only holder of the upstream credentials: the spec kept
	// in execs (and every runtime spec built from it) carries none, only
	// the flag the runtime refuses an unroutable container on.
	upstreamRouted := len(spec.Upstream) > 0
	route := routeFingerprint(spec.Upstream)
	// Reuse skips rt.Create and its refusal of a public-only container that
	// could go around the egress proxy; the suffix keeps public-only jobs on
	// containers whose creator was public-only and so passed that check.
	if spec.PublicOnly {
		route += "+public-only"
	}
	spec.Upstream = nil

	// Manifest resource limits → runtime opts. Malformed values must never
	// fail the job: warn and run unlimited (CPU=0/Memory=0 in Docker terms).
	// Timeout-only limits keep the legacy unlimited opts — the timeout is
	// enforced separately by the auto-cancel timer below.
	opts := runtime.RuntimeOpts{TraceID: spec.TraceID}
	var limitWarn error
	if cpu, mem := limitsCPUandMemory(spec.Limits); cpu != "" && mem != "" {
		ropts, err := resource.ToRuntimeOpts(resource.Limits{
			CPU:            cpu,
			Memory:         mem,
			TimeoutSeconds: timeoutSeconds(spec.Limits),
		}, spec.TraceID)
		if err != nil {
			limitWarn = err
		} else {
			opts = ropts
		}
	}

	// Pool key: normalized (lowercase) image — the acquire key for warm
	// container reuse.
	poolKey := poolKeyFor(spec)

	// Connector wiring is configured once at startup (SetPool/SetStreamBinder/
	// SetEvictor before the first Submit) — snapshot it under the lock and use
	// the locals in the un-locked sections below.
	p := m.pool
	binder := m.binder
	evictor := m.evictor
	// An agent browser session (exclusive, no connector) is never reused and
	// is bounded by the session cap and its own Docker limits: kept out of
	// the pool, it holds none of the node budget connector jobs need.
	// Cancel/Release remove it like any exclusive container.
	if spec.Exclusive && spec.NoConnector {
		p = nil
	}

	// Reserve the concurrency slot across the Create/Start window (see the
	// admission check above): the execution is not in m.execs yet.
	m.pending[id] = struct{}{}

	// Acquire-or-create (Phase 2):
	//  - pool hit: adopt the existing container. It is already running with
	//    its original manifest limits applied; the reused stream is already
	//    authenticated, so no Create/Start/token handshake is needed.
	//  - pool miss (or pool disabled): create + start a fresh container, then
	//    record it in the pool as busy.
	// poolLogs carries the Phase 3 acquire/create outcome as SEPARATE lines
	// (one event per line, never overwriting each other); logged after
	// mu.Unlock (logInfo takes mu itself — calling it here would deadlock).
	var poolLogs []string
	cpuStr, memStr := limitsCPUandMemory(spec.Limits)
	request := poolRequest(spec)
	cpuRequestMillis, memRequestBytes := request.cpuMillis, request.memBytes

	var h runtime.Handle
	reserved := false
	// A registry job that carries config but no workspace (older core-api)
	// never reuses a warm container: there is no telling whose credentials it
	// still holds.
	reusable := !spec.Exclusive && (spec.Lane == AgentLane || spec.WorkspaceID != "" || len(spec.Config) == 0)
	if p != nil {
		var acquired runtime.Handle
		ok := false
		if reusable {
			acquired, ok = p.AcquireHandle(id, poolKey, spec.WorkspaceID, route, len(spec.Config) > 0)
		}
		if ok {
			h = acquired
			// shortcut: the worker's clock. An engine whose clock runs behind
			// hides the job's first log lines; ask it for its time if that shows.
			h.LogsSince = time.Now()
			cid := h.ID
			poolLogs = append(poolLogs, fmt.Sprintf("pool reuse: container %s pool_key=%s", cid, poolKey))
			// Warm-pool reuse: the container's connector stream is already
			// live under the PREVIOUS execution's ID (the SDK loops on Recv
			// after Done and never re-registers). Route the stream to THIS
			// execution now — BindExec alone cannot: it sees only the pool
			// entry, which cleared the old execID on ReleaseToIdle. Without
			// the adopt, the next SendExecute queues behind a Register that
			// never arrives and the job deadlocks. A stream-less container
			// (dead / boot race) is evicted and falls through to a fresh
			// replica below.
			if binder != nil {
				if err := binder.AdoptStream(cid, id); err != nil {
					poolLogs = append(poolLogs, fmt.Sprintf("pool evict: container %s removed (adopt failed)", cid))
					p.Evict(id)
					// Out of the pool, no sweep ever sees it: it is removed
					// however this Submit ends. Tracked from here on, so a
					// Shutdown in between finds it too.
					evicted := runtime.Handle{ID: cid}
					m.beginRemoval(evicted)
					defer func() {
						m.logError(fmt.Sprintf("pool adopt failed: container=%s exec=%s", cid, id), err)
						dctx, dcancel := context.WithTimeout(context.Background(), ConnectorCleanupTimeout)
						defer dcancel()
						m.endRemoval(evicted, m.removeContainer(dctx, evicted, true))
					}()
					if evictor != nil {
						evictor.RemoveContainer(cid)
					}
					h = runtime.Handle{}
				} else {
					poolLogs = append(poolLogs, fmt.Sprintf("pool adopt: container=%s exec=%s", cid, id))
				}
			}
		}
		if h.ID == "" {
			// A fresh container is needed. Reserve a replica slot BEFORE the
			// slow, lock-free runtime Create so concurrent Submits cannot each
			// pass the capacity check and spawn a container — the race that
			// started 12 nuclei containers for a cap of 1. The reservation is
			// released on Create/Start failure and after Add on success.
			if reserveErr := p.reserveReplica(id, poolKey, cpuRequestMillis, memRequestBytes); reserveErr != nil {
				// Per-image quota or the node resource budget is reached: refuse
				// instead of creating a replica. The caller (job.go) backs off
				// and retries; no container is created, no Core failure is
				// recorded.
				busy, max := p.busyCount(poolKey), p.maxReplicasPerImage
				detail := fmt.Sprintf("pool_key=%s busy=%d max=%d (node budget cpu=%dm mem=%dB, request cpu=%dm mem=%dB)",
					poolKey, busy, max, p.cpuBudgetMillis, p.memBudgetBytes, cpuRequestMillis, memRequestBytes)
				// No execution was created — drop the token so a stray
				// connector can never authenticate against a ghost execution,
				// and release the reserved concurrency slot.
				delete(m.pending, id)
				m.tokenMu.Lock()
				delete(m.tokens, id)
				m.tokenMu.Unlock()
				m.deleteRoutes(id)
				m.mu.Unlock()
				for _, logLine := range poolLogs {
					m.logInfo("%s", logLine)
				}
				// Waiting for a free slot is normal queueing, not an incident:
				// the retry loop asks again every couple of seconds, so this is
				// rate-limited per image instead of flooding the activity feed.
				m.logPoolExhausted(poolKey, "pool exhausted: "+detail)
				// The detail rides on the error so a job that finally gives up
				// reports why the slot could not be found.
				return "", fmt.Errorf("%w: %s", reserveErr, detail)
			}
			reserved = true
		}
	}
	// The runtime spec is built under the lock; the Docker calls (Create
	// including the image pull, Start) run WITHOUT mu (W1): an image pull
	// inside rt.Create can take minutes and must not block Cancel/Release/
	// Inspect/ActiveCount. Token-mint atomicity and exec-registration
	// ordering (pool busy entry + proxy bind BEFORE Start) are preserved
	// by the short critical sections after each Docker call.
	var createdSpec *runtime.JobSpec
	if h.ID == "" {
		createdSpec = &runtime.JobSpec{
			Tool:    spec.Tool,
			Image:   spec.Image,
			Version: spec.Version,
			Inputs:  spec.Inputs,
			Limits:  spec.Limits,
			TraceID: spec.TraceID,
			Config:  spec.Config,
			JobID:   spec.JobID,
			// Single source of truth: the connector registers under this ID
			// (EXECUTION_ID env), matching the proxy's pending/stream key.
			ExecID: id,
			// Pooled container identity for name + labels (docker runtime).
			PoolKey: poolKey,
			// Ownership fingerprint (grpcclient.OwnerID) — forwarded verbatim
			// so DockerRuntime.Create can stamp oasm.worker_id. Dropping it
			// here would silently disable the startup orphan reconcile.
			WorkerID: spec.WorkerID,
			// Single-use auth: the connector's Register must present this
			// token (WORKER_TOKEN env); the connector server validates it
			// per-execution.
			ConnectorToken: spec.ConnectorToken,
			DirectEgress:   spec.DirectEgress,
			WorkspaceID:    spec.WorkspaceID,
			ConfigInband:   spec.ConfigInband,
			UpstreamRouted: upstreamRouted,
			PublicOnly:     spec.PublicOnly,
			Lane:           spec.Lane,
			Exclusive:      spec.Exclusive,
			Env:            spec.Env,
			Labels:         spec.Labels,
			ProxyEnv:       spec.ProxyEnv,
			NoConnector:    spec.NoConnector,
		}
	}
	m.mu.Unlock()

	if createdSpec != nil {
		created, err := m.rt.Create(ctx, *createdSpec, opts)
		if err != nil {
			// No execution was created — drop the token so a stray connector
			// can never authenticate against a ghost execution, and release
			// the reserved concurrency slot and replica reservation.
			m.mu.Lock()
			delete(m.pending, id)
			m.mu.Unlock()
			m.tokenMu.Lock()
			delete(m.tokens, id)
			m.tokenMu.Unlock()
			m.deleteRoutes(id)
			if reserved {
				p.ReleaseReplica(id)
			}
			if created.ID != "" {
				// Create could not clean up after itself.
				m.beginRemoval(created)
				m.endRemoval(created, err)
			}
			return "", err
		}
		h = created
		// Track the replica as busy FIRST: a connector that dials back while
		// the container boots must find the pool entry consistent (Sweep never
		// races a not-yet-tracked execution). Short critical section — no
		// runtime call inside.
		m.mu.Lock()
		if p != nil {
			p.Add(poolEntry{
				ID:               h.ID,
				Name:             h.Name,
				Image:            spec.Image,
				ImageVersion:     spec.Version,
				Tool:             spec.Tool,
				PoolKey:          poolKey,
				Tenant:           spec.WorkspaceID,
				Direct:           spec.DirectEgress,
				EnvConfig:        len(spec.Config) > 0 && !spec.ConfigInband,
				route:            route,
				CPU:              cpuStr,
				Memory:           memStr,
				CPURequestMillis: cpuRequestMillis,
				MemRequestBytes:  memRequestBytes,
				State:            PoolStateBusy,
				ExecID:           id,
				LastJobID:        spec.JobID,
				LastTraceID:      spec.TraceID,
				CreatedAt:        h.CreatedAt,
			})
			poolLogs = append(poolLogs, fmt.Sprintf("pool miss: created replica container %s pool_key=%s busy=%d max=%d",
				h.ID, poolKey, p.busyCount(poolKey), p.maxReplicasPerImage))
			if reserved {
				// The pending creation is now a tracked busy container.
				p.ReleaseReplica(id)
			}
		}
		// Bind before Start. DockerRuntime.Create has already started the
		// container, so its connector may have registered by now; BindExec
		// then moves that stream under the container ID, which warm-pool
		// reuse adopts it by.
		if binder != nil {
			binder.BindExec(id, h.ID)
		}
		m.mu.Unlock()
		if err := m.rt.Start(ctx, h); err != nil {
			// Start failed: no execution exists. Undo the pool/proxy wiring
			// staged above (pool/binder/evictor carry their own locks — safe
			// without mu) and drop the single-use token so no ghost execution
			// can authenticate against a container that never ran.
			if p != nil {
				if cid := p.Evict(id); cid != "" && evictor != nil {
					evictor.RemoveContainer(cid)
				}
				if reserved {
					p.ReleaseReplica(id)
				}
			}
			if binder != nil {
				binder.ReleaseExec(id)
			}
			// Evicted or never pooled, no sweeper ever sees the container,
			// and Create may already have started it: remove it here.
			// Detached, as a cancelled ctx is the usual cause of the failure.
			dctx, dcancel := context.WithTimeout(context.Background(), ConnectorCleanupTimeout)
			_ = m.removeContainer(dctx, h, true)
			dcancel()
			m.tokenMu.Lock()
			delete(m.tokens, id)
			m.tokenMu.Unlock()
			m.deleteRoutes(id)
			m.mu.Lock()
			delete(m.pending, id)
			m.mu.Unlock()
			return "", err
		}
	}
	m.mu.Lock()
	now := time.Now().UTC()
	m.execs[id] = &Execution{
		ID:             id,
		Spec:           spec,
		State:          StateRunning,
		Handle:         h,
		CreatedAt:      now,
		StartedAt:      now,
		StateChangedAt: now,
	}
	// Route this execution to its container in the proxy. On a pool hit the
	// stream may already be live — BindExec pre-closes the registration signal
	// so the drain skips the connect timer.
	if binder != nil {
		binder.BindExec(id, h.ID)
	}
	// Registration completes the Submit: the reserved slot becomes a real
	// execution (pending → execs, same admission count total).
	delete(m.pending, id)
	m.mu.Unlock()

	// Never log the token value — only that it was set. Logged outside the
	// critical section (logInfo takes mu). Each phase-3 event is its own line.
	for _, line := range poolLogs {
		m.logInfo("%s", line)
	}
	m.logInfo("execution token set token_set=%t", true)
	if limitWarn != nil {
		m.logInfo("running unlimited: invalid resource limits (%v)", limitWarn)
	}
	m.armTimeout(id, spec)
	return id, nil
}

// armTimeout auto-cancels the execution when spec.Limits carries
// timeoutSeconds > 0.
func (m *Manager) armTimeout(id string, spec JobSpec) {
	if secs := timeoutSeconds(spec.Limits); secs > 0 {
		m.armTimeoutAfter(id, time.Duration(secs)*time.Second)
	}
}

func (m *Manager) armTimeoutAfter(id string, limit time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e, ok := m.execs[id]; ok {
		e.deadline = time.Now().Add(limit)
		e.timeout = time.AfterFunc(limit, func() { m.cancelTimeout(id, limit) })
	}
}

// cancelTimeout cancels an execution that reached its time limit. The handler
// hears of it first: the cancel ends the connector stream, and with it the
// drain that reports why.
func (m *Manager) cancelTimeout(execID string, limit time.Duration) {
	m.mu.Lock()
	_, running := m.execs[execID]
	onTimeout := m.onTimeout
	m.mu.Unlock()
	if !running {
		return
	}
	if onTimeout != nil {
		onTimeout(execID, limit)
	}
	if err := m.Cancel(context.Background(), execID); err != nil && !errors.Is(err, ErrNotFound) {
		m.logError("timeout cancel failed", err)
	}
}

// untrackLocked forgets an execution that ended, and its time limit (must hold
// mu).
func (m *Manager) untrackLocked(id string) {
	if e, ok := m.execs[id]; ok {
		if e.timeout != nil {
			e.timeout.Stop()
		}
		delete(m.execs, id)
	}
}

// FreedSlots reports how many busy container slots have been freed for spec's
// pool key and node-wide (see PoolManager.FreedSlots). Zero when the pool is
// disabled.
func (m *Manager) FreedSlots(spec JobSpec) (image, node uint64) {
	if m.pool == nil {
		return 0, 0
	}
	return m.pool.FreedSlots(poolKeyFor(spec))
}

// SlotsInUse reports whether the container slots of spec's pool key, or with
// node those of any image, are held for good reason: a container is being
// created, image pull included, or an execution is within its time limit.
func (m *Manager) SlotsInUse(spec JobSpec, node bool) bool {
	key := poolKeyFor(spec)
	if m.pool != nil && m.pool.creating(key, node) {
		return true
	}
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, e := range m.execs {
		if (node || poolKeyFor(e.Spec) == key) && e.deadline.After(now) {
			return true
		}
	}
	return false
}

// WaitForImage see PoolManager.WaitForImage.
func (m *Manager) WaitForImage(n int) {
	if m.pool != nil {
		m.pool.WaitForImage(n)
	}
}

// StallJob see PoolManager.StallJob.
func (m *Manager) StallJob(tool string, n int) {
	if m.pool != nil {
		m.pool.StallJob(tool, n)
	}
}

// poolRequest is what spec needs from the pool: its key and, as numbers, the
// manifest limits core-api attached to the job. A job without any (should not
// happen for connector jobs) counts with conservative defaults.
func poolRequest(spec JobSpec) replicaRequest {
	r := replicaRequest{poolKey: poolKeyFor(spec), cpuMillis: defaultCPURequestMillis, memBytes: defaultMemRequestBytes}
	cpu, mem := limitsCPUandMemory(spec.Limits)
	if v, err := resource.ParseCPU(cpu); err == nil && v > 0 {
		r.cpuMillis = v
	}
	if v, err := resource.ParseMemoryToBytes(mem); err == nil && v > 0 {
		r.memBytes = v
	}
	return r
}

// HoldClaims see PoolManager.HoldClaims.
func (m *Manager) HoldClaims(n int) {
	if m.pool != nil {
		m.pool.HoldClaims(n)
	}
}

// Overtaken reports whether spec would have room on the node if it were not for
// the containers that got theirs after since.
func (m *Manager) Overtaken(spec JobSpec, since time.Time) bool {
	if m.pool == nil {
		return false
	}
	return m.pool.overtaken(poolRequest(spec), since)
}

// StalledTools see PoolManager.StalledTools.
func (m *Manager) StalledTools() []string {
	if m.pool == nil {
		return nil
	}
	return m.pool.StalledTools()
}

// SlotFreed returns a channel that closes the next time a container slot frees
// up (see PoolManager.SlotFreed). Nil, which never fires, without a pool.
func (m *Manager) SlotFreed() <-chan struct{} {
	if m.pool == nil {
		return nil
	}
	return m.pool.SlotFreed()
}

// SubmitWithTimeout submits and auto-cancels after timeout (0 disables).
// Arms its own timer only when spec.Limits does NOT already carry timeoutSeconds,
// otherwise Submit's built-in timer would fire too — avoid double-arm duplicate cancels.
func (m *Manager) SubmitWithTimeout(ctx context.Context, spec JobSpec, timeout time.Duration) (string, error) {
	if timeout > 0 && timeoutSeconds(spec.Limits) <= 0 {
		id, err := m.Submit(ctx, spec)
		if err != nil {
			return "", err
		}
		m.armTimeoutAfter(id, timeout)
		return id, nil
	}
	return m.Submit(ctx, spec)
}

// Cancel marks the execution cancelled and stops tracking it. The container is
// stopped and removed immediately (rt.Cancel + rt.Cleanup) regardless of pool
// state — a cancelled execution never leaves a warm container behind.
func (m *Manager) Cancel(ctx context.Context, id string) error {
	return m.cancel(ctx, id, true)
}

// Kill is Cancel without the graceful stop: the forced removal kills the
// container at once. For a job core cancelled, whose scan must stop sending
// traffic now, not after the stop grace period. It fails when the container
// could not be confirmed gone, and with ErrNotFound when the execution had
// already finished.
func (m *Manager) Kill(ctx context.Context, id string) error {
	return m.cancel(ctx, id, false)
}

func (m *Manager) cancel(ctx context.Context, id string, graceful bool) error {
	m.mu.Lock()
	e, ok := m.execs[id]
	if !ok {
		m.mu.Unlock()
		return ErrNotFound
	}
	h := e.Handle
	e.State = StateCancelled
	m.untrackLocked(id)
	m.deleteRoutes(id)
	// Single-use: the token dies with its execution, plus the pooled
	// creator token of the container cancelled with it.
	m.tokenMu.Lock()
	delete(m.tokens, id)
	if m.pool != nil {
		if creator := m.pool.CreatingExec(id); creator != "" {
			delete(m.tokens, creator)
		}
	}
	m.tokenMu.Unlock()
	// Pooled container dies with its cancelled execution.
	handedOver := false
	if m.pool != nil {
		cid := m.pool.Evict(id)
		if cid != "" && m.evictor != nil {
			m.evictor.RemoveContainer(cid)
		}
		// The pool still has the container but no longer under id: a clean
		// Done (ReleaseToIdle) gave it back while id was still tracked, and
		// another execution took it. Removing it would kill that execution
		// (#1012). This holds for any path that hands a container back.
		handedOver = cid == "" && m.pool.Tracks(h.ID)
	}
	if m.binder != nil {
		m.binder.ReleaseExec(id)
	}
	m.mu.Unlock()
	if handedOver {
		return fmt.Errorf("%w: execution %s already finished, container %s went to another execution", ErrNotFound, id, h.ID)
	}
	_ = m.removeContainer(ctx, h, graceful)
	if !graceful {
		return m.confirmRemoved(ctx, h)
	}
	return nil
}

// killCheckTimeout bounds each check and retry of a forced removal.
const killCheckTimeout = 10 * time.Second

// confirmRemoved checks that a forced removal took: the execution is no longer
// tracked, and a container still running would scan on unseen. Only a missing or stopped container counts as gone.
// Otherwise (still running, or the check failed) the removal is retried once,
// then tried again after a graceful stop, which can work where the kill did
// not. Each step gets its own deadline, as the first removal may have used up
// ctx's. Whatever is left after that is SweepLoop's to retry.
func (m *Manager) confirmRemoved(ctx context.Context, h runtime.Handle) error {
	fresh := func() (context.Context, context.CancelFunc) {
		return context.WithTimeout(context.WithoutCancel(ctx), killCheckTimeout)
	}
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt == 2 {
			// Longer than killCheckTimeout: the stop waits out its grace period.
			sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), ConnectorCleanupTimeout)
			if err := m.rt.Cancel(sctx, h); err != nil {
				m.logError("container stop failed", err)
			}
			cancel()
		}
		if attempt > 0 {
			rctx, cancel := fresh()
			_ = m.removeContainer(rctx, h, false)
			cancel()
		}
		cctx, cancel := fresh()
		state, err := m.rt.Inspect(cctx, h)
		cancel()
		if runtime.IsNotFound(err) || (err == nil && !state.Running) {
			return nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return fmt.Errorf("container %s may still be running after the forced removal: %w", h.ID, lastErr)
	}
	return fmt.Errorf("container %s still running after the forced removal", h.ID)
}

// Release retires an execution's claim on its container. With a pool wired the
// container is handed back IDLE for reuse (no Cleanup — it stays alive for the
// next execution of the same image); without a pool the legacy 1:1 teardown
// (immediate Cleanup) runs, as it does for an Exclusive execution.
// OnConnectorDown is the legacy name for this signal.
func (m *Manager) Release(ctx context.Context, execID string) error {
	// An exclusive container never goes back to the pool: it is removed.
	m.mu.Lock()
	cur, tracked := m.execs[execID]
	exclusive := tracked && cur.Spec.Exclusive
	m.mu.Unlock()
	if exclusive {
		return m.Cancel(ctx, execID)
	}
	m.mu.Lock()
	// The execution leaves execs before its container turns idle, in the
	// same critical section. Otherwise a Submit could take the container and
	// a racing Cancel/Kill of this execution would still find its handle and
	// remove the container now serving that Submit (#1012).
	e, ok := m.execs[execID]
	var h runtime.Handle
	if ok {
		h = e.Handle
		e.State = StateDone
		m.untrackLocked(execID)
	}
	// Unlike its token, the route goes now even when the container is kept,
	// and before the container turns idle: an idle container's label (its
	// creator) must never route.
	m.deleteRoutes(execID)
	if m.pool != nil {
		m.pool.ReleaseToIdle(execID)
	}
	if m.afterReleaseToIdle != nil {
		m.afterReleaseToIdle()
	}
	// Pool wired: the container (and its creator token) survives for reuse;
	// gcEgressTokens owns deletion. Without a pool the 1:1 path deletes now.
	if m.pool == nil {
		m.tokenMu.Lock()
		delete(m.tokens, execID)
		m.tokenMu.Unlock()
	}
	if m.binder != nil {
		m.binder.ReleaseExec(execID)
	}
	m.mu.Unlock()
	if !ok {
		return nil
	}
	if m.pool == nil {
		_ = m.removeContainer(ctx, h, false)
	}
	return nil
}

// OnConnectorDown is the legacy name for Release; a connector's disconnect
// releases this execution's claim on its container.
func (m *Manager) OnConnectorDown(ctx context.Context, execID string) error {
	return m.Release(ctx, execID)
}

// IsIdle reports whether the container backing execID is idle (no execution
// in flight). The job drain uses it to skip container health checks while a
// reused container sits between executions. False when the pool is disabled.
func (m *Manager) IsIdle(execID string) bool {
	if m.pool == nil {
		return false
	}
	return m.pool.IsIdle(execID)
}

// HandedBack reports whether the container of a still tracked execution went
// back to the pool, where the next job may be running in it by now.
func (m *Manager) HandedBack(execID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.execs[execID]
	return ok && m.pool != nil && m.pool.handedBack(e.Handle.ID, execID)
}

// ReleaseToIdle implements connector.IdleNotifier: the connector server calls
// it after a clean Done so the pooled container goes back to the idle queue
// for reuse. No-op when the pool is disabled.
func (m *Manager) ReleaseToIdle(execID string) {
	// A clean Done ends the execution's egress; drop its route before the
	// container turns idle, so the idle label never routes (see Release).
	m.deleteRoutes(execID)
	if m.pool == nil {
		return
	}
	m.pool.ReleaseToIdle(execID)
}

// ContainerDown implements connector.IdleNotifier: the connector stream died
// unexpectedly, so the container can never be reused. It is evicted from the
// pool, stopped, removed and dropped from the proxy. No-op when the pool is
// disabled or the container is already gone.
func (m *Manager) ContainerDown(execID string) {
	// Single-use token: the token dies with its execution. Stream death is
	// terminal for this execution whether or not the pool is enabled, so the
	// token is deleted BEFORE the pool-nil early return.
	m.tokenMu.Lock()
	delete(m.tokens, execID)
	if m.pool != nil {
		if creator := m.pool.CreatingExec(execID); creator != "" {
			delete(m.tokens, creator)
		}
	}
	m.tokenMu.Unlock()
	m.deleteRoutes(execID)
	if m.pool == nil {
		return
	}
	cid := m.pool.Evict(execID)
	if cid == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), ConnectorCleanupTimeout)
	defer cancel()
	err := m.removeContainer(ctx, runtime.Handle{ID: cid}, true)
	if m.evictor != nil {
		m.evictor.RemoveContainer(cid)
	}
	if err == nil {
		m.logInfo("pool evict: container %s removed (connector stream down)", cid)
	}
}

// SweepLoop runs until ctx is cancelled. Every ConnectorSweepInterval it
// removes idle containers past the idle timeout, retries the removals that
// failed, and drops tokens and routes nothing uses any more.
func (m *Manager) SweepLoop(ctx context.Context) {
	ticker := time.NewTicker(ConnectorSweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.sweep(ctx, time.Now())
		}
	}
}

func (m *Manager) sweep(ctx context.Context, now time.Time) {
	if m.pool != nil {
		// Tracked as removals the moment they leave the pool: they are stopped
		// one by one, and a Shutdown meanwhile must find the ones still waiting.
		m.mu.Lock()
		stale := m.pool.Sweep(now)
		for _, e := range stale {
			m.beginRemoval(runtime.Handle{ID: e.ID})
		}
		m.mu.Unlock()
		for _, e := range stale {
			m.endRemoval(runtime.Handle{ID: e.ID}, m.sweepContainer(e))
		}
	}
	m.retryRemovals(ctx)
	// Bound retained proxy credentials to live execs + pooled creators.
	m.gcEgressTokens()
}

// Shutdown removes every container of this worker at once, busy or idle, and
// ends the executions in them. No graceful stop: work had its chance to finish
// before this, and the container of a stopped worker is up forever. It returns
// when all are gone or ctx ends.
func (m *Manager) Shutdown(ctx context.Context) {
	leaving := map[string]runtime.Handle{}
	m.mu.Lock()
	for id, e := range m.execs {
		leaving[e.Handle.ID] = e.Handle
		e.State = StateCancelled
		m.untrackLocked(id)
		m.deleteRoutes(id)
		if m.binder != nil {
			m.binder.ReleaseExec(id)
		}
	}
	if m.pool != nil {
		for _, id := range m.pool.TakeAll() {
			leaving[id] = runtime.Handle{ID: id}
		}
	}
	evictor := m.evictor
	m.mu.Unlock()
	m.removeMu.Lock()
	for id, r := range m.removing {
		leaving[id] = r.handle
	}
	m.removeMu.Unlock()

	var wg sync.WaitGroup
	for id, h := range leaving {
		wg.Go(func() {
			if m.removeContainer(ctx, h, false) != nil && ctx.Err() == nil {
				_ = m.removeContainer(ctx, h, false)
			}
			if evictor != nil {
				evictor.RemoveContainer(id)
			}
		})
	}
	wg.Wait()
	m.gcEgressTokens()
}

// sweepContainer tears down one expired idle container (Stop+Cleanup) and
// removes it from the proxy. Best-effort: failures are logged, never fatal.
func (m *Manager) sweepContainer(e poolEntry) error {
	// A swept entry that still names an execution (defensive: released entries
	// are cleared by ReleaseToIdle) drops that execution's single-use token
	// with it — no token survives the container that carried it.
	if e.ExecID != "" || e.TokenExecID != "" {
		m.tokenMu.Lock()
		delete(m.tokens, e.ExecID)
		delete(m.tokens, e.TokenExecID)
		m.tokenMu.Unlock()
		m.deleteRoutes(e.ExecID, e.TokenExecID)
	}
	ctx, cancel := context.WithTimeout(context.Background(), ConnectorCleanupTimeout)
	defer cancel()
	err := m.removeContainer(ctx, runtime.Handle{ID: e.ID}, true)
	if m.evictor != nil {
		m.evictor.RemoveContainer(e.ID)
	}
	if err == nil {
		m.logInfo("pool sweep: idle container %s removed (pool_key=%s)", e.ID, e.PoolKey)
	}
	return err
}

// ActiveCount returns the number of active executions.
func (m *Manager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.execs)
}

// subtleEqual compares two credentials in constant time; empty never matches.
func subtleEqual(a, b string) bool {
	if len(a) == 0 || len(b) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// ProxyAuth validates one egress proxy credential and returns the execution
// label for proxy log lines. It accepts live execution tokens and retained
// creator tokens of pooled containers: the same single-use token the
// connector presents on Register authorizes its proxy traffic.
func (m *Manager) ProxyAuth(token string) (string, bool) {
	if token == "" {
		return "", false
	}
	m.tokenMu.RLock()
	var matched string
	for execID, tok := range m.tokens {
		if subtleEqual(tok, token) {
			matched = execID
			break
		}
	}
	m.tokenMu.RUnlock()
	if matched == "" {
		return "", false
	}
	// Attribute reuse traffic to the execution actually running on the
	// container, not the (possibly finished) creator that minted the token.
	// tokenMu is released before taking m.mu: Cancel/Release hold m.mu and
	// then take tokenMu, so holding both in the reverse order deadlocks the
	// worker when a proxy request races job teardown.
	m.mu.Lock()
	pool := m.pool
	m.mu.Unlock()
	if pool != nil {
		if cur := pool.CurrentExecForToken(matched); cur != "" {
			return cur, true
		}
	}
	return matched, true
}

// gcEgressTokens drops retained tokens no live execution or pooled creator
// needs, and every route whose execution is gone (gcEgressRoutes). Runs each
// SweepLoop tick and in Shutdown. mu is held throughout so a Submit cannot
// mint a token or route between the snapshot and the deletes; in-flight
// Submits (pending) are kept.
func (m *Manager) gcEgressTokens() {
	m.mu.Lock()
	defer m.mu.Unlock()
	live := make(map[string]bool, len(m.execs)+len(m.pending))
	for id := range m.execs {
		live[id] = true
	}
	for id := range m.pending {
		live[id] = true
	}
	// Routes first: a pooled creator keeps its token, never its route.
	m.gcEgressRoutes(live)
	if m.pool != nil {
		for _, creator := range m.pool.CreatingExecs() {
			live[creator] = true
		}
	}
	m.tokenMu.Lock()
	for id := range m.tokens {
		if !live[id] {
			delete(m.tokens, id)
		}
	}
	// Exec ids are never reused, so a stale mark only costs memory.
	for id := range m.noConnector {
		if _, ok := m.tokens[id]; !ok {
			delete(m.noConnector, id)
		}
	}
	m.tokenMu.Unlock()
}

// ExecToken returns the per-execution token for an execution (the egress
// proxy credential, and the connector auth token unless the execution is
// no-connector; see RegisterToken), and whether one exists. Any concurrently
// deleted token (Release/Cancel/Submit failure) reads as not-found.
func (m *Manager) ExecToken(execID string) (string, bool) {
	m.tokenMu.RLock()
	defer m.tokenMu.RUnlock()
	tok, ok := m.tokens[execID]
	return tok, ok
}

// RegisterToken implements connector.TokenLookup: the token the gateway
// checks a Register against, read from its handshake goroutines. A
// no-connector execution reads as known with an empty token, which matches
// nothing and never falls back to the shared secret.
func (m *Manager) RegisterToken(execID string) (string, bool) {
	m.tokenMu.RLock()
	defer m.tokenMu.RUnlock()
	tok, ok := m.tokens[execID]
	if _, no := m.noConnector[execID]; no {
		return "", ok
	}
	return tok, ok
}

// ContainerToken returns the token baked into the proxy env of the container
// backing execID. A reused warm container keeps its creator's env, so that is
// the creator's token, not execID's own; otherwise it is ExecToken(execID).
func (m *Manager) ContainerToken(execID string) (string, bool) {
	m.mu.Lock()
	pool := m.pool
	m.mu.Unlock()
	if pool != nil {
		if creator := pool.CreatingExec(execID); creator != "" {
			return m.ExecToken(creator)
		}
	}
	return m.ExecToken(execID)
}

// Inspect returns the runtime inspect result for an execution by ID
// (health monitor). Errors when the execution is unknown or the runtime
// inspect fails.
func (m *Manager) Inspect(ctx context.Context, id string) (runtime.InspectResult, error) {
	m.mu.Lock()
	e, ok := m.execs[id]
	m.mu.Unlock()
	if !ok {
		return runtime.InspectResult{}, fmt.Errorf("execution %s not found", id)
	}
	return m.rt.Inspect(ctx, e.Handle)
}

// Logs opens the runtime log stream for an execution by ID (log tailer).
func (m *Manager) Logs(ctx context.Context, id string) (<-chan []byte, error) {
	m.mu.Lock()
	e, ok := m.execs[id]
	m.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("execution %s not found", id)
	}
	return m.rt.Logs(ctx, e.Handle)
}

func timeoutSeconds(limits map[string]any) int {
	if limits == nil {
		return 0
	}
	switch v := limits[JobTimeoutSecondsKey].(type) {
	case int:
		return v
	case int64:
		return int(v)
	case float64:
		return int(v)
	}
	return 0
}

// limitsCPUandMemory extracts the CPU/memory strings from a Limits map.
// Missing or wrong-typed values yield empty strings (→ unlimited run).
func limitsCPUandMemory(limits map[string]any) (string, string) {
	if limits == nil {
		return "", ""
	}
	cpu, _ := limits[JobCPUKey].(string)
	mem, _ := limits[JobMemoryKey].(string)
	return cpu, mem
}

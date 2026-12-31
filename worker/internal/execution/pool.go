package execution

import (
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	"oasm-worker/internal/runtime"
)

// ErrPoolExhausted is returned by Manager.Submit (Phase 3 replica policy)
// when the image's replica quota is reached — no idle container AND every
// pooled container of the image is busy. The caller backs off and retries;
// the job is never failed to Core on this error.
var ErrPoolExhausted = errors.New("pool exhausted: max replicas reached for image")

// ErrNodeBudgetExhausted is the node CPU/RAM budget refusal. It wraps
// ErrPoolExhausted so existing errors.Is(err, ErrPoolExhausted) wait loops
// still match; it is the only refusal the agent lane can hit.
var ErrNodeBudgetExhausted = fmt.Errorf("%w: node cpu/mem budget exhausted", ErrPoolExhausted)

// ---------------------------------------------------------------------------
// Warm-pool container reuse (Phase 2).
//
// Ubiquitous language: a "pool entry" is one docker container that survives
// its execution. It flips between PoolStateIdle (stream registered, no
// execution in flight) and PoolStateBusy (max one execution at a time —
// MaxJobsPerContainer=1 is enforced by the state machine itself). The pool key
// is the normalized (lowercase) container image: a new job of the same image
// acquires the container instead of creating a fresh one.
// ---------------------------------------------------------------------------

// PoolState is the lifecycle state of a pooled container.
type PoolState string

const (
	// PoolStateIdle: container registered with the connector server, no
	// execution in flight — eligible for Acquire.
	PoolStateIdle PoolState = "idle"
	// PoolStateBusy: an execution is in flight on this container — not
	// acquirable (MaxJobsPerContainer=1).
	PoolStateBusy PoolState = "busy"
)

// poolEntry is one pooled container. Keyed by container ID in byID; idle
// entries are additionally indexed by PoolKey for Acquire.
type poolEntry struct {
	ID           string // docker container ID (runtime Handle.ID)
	Name         string // human-readable OASM container name
	Image        string // container image
	ImageVersion string // resolved connector version
	Tool         string // connector/tool slug
	PoolKey      string // normalized image (lowercase) — the acquire key
	Tenant       string // workspace of the job that created it; reused only within it
	// Direct: created for an egress: direct job, so attached to the bridge
	// and outside the egress proxy; never reused by a routed job.
	Direct bool
	// EnvConfig: created with a config profile in its env (OASM_CONFIG).
	EnvConfig bool
	// route is routeFingerprint of the creating job's upstream route ("" =
	// direct), suffixed "+public-only" for a public-only job; only a job with
	// the same route reuses the container. A digest, but still never log it.
	route          string
	Stream         string    // connector stream identity; set once the SDK registers
	State          PoolState // idle | busy
	CreatedAt      time.Time
	StateChangedAt time.Time
	LastUsedAt     time.Time // last transition time; Sweep evicts idle entries past the idle timeout
	ExecID         string    // owner execution ("" when idle)
	// TokenExecID is the creating execution whose single-use token stays
	// valid while this container lives (set on first ReleaseToIdle): pooled
	// reuse authenticates proxy traffic as the creator.
	TokenExecID string
	LastJobID   string
	LastTraceID string
	CPU         string // manifest cpu the container was created with (informational)
	Memory      string // manifest memory the container was created with (informational)
	// Declared limits as numbers, reserved against the node budget while busy.
	CPURequestMillis int
	MemRequestBytes  int
}

// PoolManager tracks pooled containers and hands them out for reuse. It is
// pure in-memory state — the Manager drives the runtime (Stop/Cleanup) when
// Sweep/Evict decide a container must go.
type PoolManager struct {
	mu                  sync.Mutex
	idleTimeout         time.Duration
	maxReplicasPerImage int // Phase 3 replica policy: busy containers per image cap, enforced via ReserveReplica
	maxJobsPerContainer int // concurrency cap per container (1 in Phase 2)
	// Resource budget: allocatable CPU (millicores) and memory (bytes) the node
	// may reserve for connector containers; 0 disables that dimension. Admission
	// sums each running container's DECLARED limit (the manifest resourceDefaults
	// carried by its job) and admits a new container only while it still fits — a
	// per-image count cap alone cannot stop a burst of large-memory images (e.g.
	// nuclei requests 4GiB) from exhausting RAM.
	cpuBudgetMillis int
	memBudgetBytes  int
	byID            map[string]*poolEntry
	idleByKey       map[string][]string // poolKey -> ordered container IDs (oldest LastUsedAt first)
	// owner maps execID → container ID for IsIdle lookups: ReleaseToIdle
	// clears the entry's ExecID (its execution is over) but the container is
	// still the same one backing that execID while it sits idle.
	owner map[string]string
	// pendingReplicas maps a reservation token (the execution ID) to the
	// resources it claims. ReserveReplica records it under mu BEFORE the slow
	// runtime Create so concurrent Submits cannot all pass the capacity check and
	// each spawn a replica (the race that started 12 nuclei containers for a cap
	// of 1). ReleaseReplica drops it on Create/Start failure or after Add.
	pendingReplicas map[string]replicaRequest
	// freedByKey / freedTotal count busy slots freed (released or evicted) per
	// pool key and node-wide. A job queued on ErrPoolExhausted watches them to
	// tell a draining queue from a wedged one.
	freedByKey map[string]uint64
	freedTotal uint64
	// imageWaits counts the jobs waiting for their own image: for a container
	// of it (replica cap) or for the end of its backoff.
	imageWaits int
	// stalled counts, per tool, the imageWaits that saw no slot free up for long
	// (StallJob).
	stalled map[string]int
	// claimHolds counts the jobs that need the node to run empty (HoldClaims).
	claimHolds int
	// slotFreed is closed, and replaced, whenever capacity frees up.
	slotFreed chan struct{}
	// now is injectable for deterministic Sweep tests; defaults to time.Now.
	now func() time.Time
}

// replicaRequest is one in-flight container creation: the pool key and the
// declared resources it reserves until the container is created (Add) or the
// attempt fails.
type replicaRequest struct {
	poolKey   string
	cpuMillis int
	memBytes  int
}

// NewPoolManager creates an empty pool.
func NewPoolManager(idleTimeout time.Duration, maxReplicasPerImage, maxJobsPerContainer int) *PoolManager {
	return &PoolManager{
		idleTimeout:         idleTimeout,
		maxReplicasPerImage: maxReplicasPerImage,
		maxJobsPerContainer: maxJobsPerContainer,
		byID:                map[string]*poolEntry{},
		idleByKey:           map[string][]string{},
		owner:               map[string]string{},
		pendingReplicas:     map[string]replicaRequest{},
		stalled:             map[string]int{},
		freedByKey:          map[string]uint64{},
		slotFreed:           make(chan struct{}),
		now:                 time.Now,
	}
}

// normalizePoolKey canonicalizes the acquire key: lowercase image, trimmed.
func normalizePoolKey(image string) string {
	return strings.ToLower(strings.TrimSpace(image))
}

// AgentLane is JobSpec.Lane for jobs dispatched by an AI agent.
const AgentLane = "agent"

// poolKeyFor is the warm-pool acquire key: the normalized image, suffixed on
// the agent lane so agent and registry jobs never share a container.
func poolKeyFor(spec JobSpec) string {
	key := normalizePoolKey(spec.Image)
	if spec.Lane == AgentLane {
		key += agentPoolSuffix
	}
	return key
}

const agentPoolSuffix = "#" + AgentLane

// isAgentPoolKey reports whether key was built by poolKeyFor for an agent job.
func isAgentPoolKey(key string) bool { return strings.HasSuffix(key, agentPoolSuffix) }

// Add records a freshly created container in the pool as idle.
func (p *PoolManager) Add(entry poolEntry) {
	p.mu.Lock()
	defer p.mu.Unlock()
	entry.PoolKey = normalizePoolKey(entry.PoolKey)
	if entry.State == "" {
		entry.State = PoolStateIdle
	}
	now := p.now()
	if entry.CreatedAt.IsZero() {
		entry.CreatedAt = now
	}
	if entry.StateChangedAt.IsZero() {
		entry.StateChangedAt = now
	}
	if entry.LastUsedAt.IsZero() {
		entry.LastUsedAt = now
	}
	e := entry
	p.byID[e.ID] = &e
	if e.ExecID != "" {
		// Register the owner mapping for freshly CREATED containers too
		// (not just Acquire hits): ReleaseToIdle/Evict/IsIdle resolve the
		// container through owner[execID]. Without this a created container
		// stuck Busy could never be handed back or evicted.
		p.owner[e.ExecID] = e.ID
	}
	if e.State == PoolStateIdle {
		p.indexIdle(e.ID, e.PoolKey)
	}
}

// indexIdle appends an idle container to its pool-key queue (must hold mu).
func (p *PoolManager) indexIdle(cid, key string) {
	p.idleByKey[key] = append(p.idleByKey[key], cid)
}

// unindexIdle removes a container ID from its pool-key idle queue (must hold mu).
func (p *PoolManager) unindexIdle(cid, key string) {
	q := p.idleByKey[key]
	for i, id := range q {
		if id == cid {
			p.idleByKey[key] = append(q[:i], q[i+1:]...)
			if len(p.idleByKey[key]) == 0 {
				delete(p.idleByKey, key)
			}
			return
		}
	}
}

// Acquire assigns an idle container of the given image key to execID.
// Returns the container ID and true on a pool hit; false on a miss (the
// caller then creates a fresh container). MaxJobsPerContainer=1 is enforced
// structurally: busy entries are not in the idle queue.
func (p *PoolManager) Acquire(execID, image string) (string, bool) {
	handle, ok := p.AcquireHandle(execID, image, "", "", true)
	return handle.ID, ok
}

// AcquireHandle is Acquire with the stable container handle preserved. The
// manager needs the name after a warm-pool reuse so telemetry can identify the
// container even though the original Create call is no longer in the execution.
// Only a container created for the same tenant (workspace) is handed out: it
// still carries the env and /tmp state of the jobs it ran. route is the
// job's routeFingerprint: the container's connector may still hold tunnels
// dialled under its last route, so only a job with the same route gets it. A
// routed job never gets a direct container either: it would go around the
// egress proxy that enforces the route. Nor does a job without config get a
// container with config in its env, which the connector would fall back to.
func (p *PoolManager) AcquireHandle(execID, image, tenant, route string, hasConfig bool) (runtime.Handle, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := normalizePoolKey(image)
	q := p.idleByKey[key]
	for i := 0; i < len(q); {
		cid := q[i]
		e, ok := p.byID[cid]
		if !ok || e.State != PoolStateIdle {
			// entry vanished or busy — drop from queue, try next
			q = append(q[:i], q[i+1:]...)
			p.idleByKey[key] = q
			continue
		}
		if e.Tenant != tenant || e.route != route || (route != "" && e.Direct) || (e.EnvConfig && !hasConfig) {
			i++
			continue
		}
		if p.admitLocked(key, e.CPURequestMillis, e.MemRequestBytes) != nil {
			return runtime.Handle{}, false // the caller's reservation is refused too and waits
		}
		e.State = PoolStateBusy
		e.ExecID = execID
		e.LastUsedAt = p.now()
		e.StateChangedAt = e.LastUsedAt
		// Re-acquire takes the container over from its previous execution.
		// ReleaseToIdle deliberately KEEPS the previous owner mapping (for
		// IsIdle) and clears the entry's ExecID, so the stale mapping is only
		// discoverable through the owner map itself: purge every entry pointing
		// at this container BEFORE re-owning it — otherwise the owner map grows
		// one dead entry per reuse and a late Evict(oldExecID) would remove a
		// container now running the NEW execution.
		p.purgeOwnerByContainer(cid)
		p.owner[execID] = cid
		p.unindexIdle(cid, key)
		return runtime.Handle{ID: e.ID, Name: e.Name}, true
	}
	return runtime.Handle{}, false
}

// ReleaseToIdle returns the container owned by execID to the idle queue.
// The owner mapping is KEPT: IsIdle(execID) must answer "the container is
// idle (no execution in flight)" during the drain's final health polls.
// Idempotent for unknown/missing entries (caller treats it best-effort).
func (p *PoolManager) ReleaseToIdle(execID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	cid, ok := p.owner[execID]
	if !ok {
		return
	}
	if e, ok := p.byID[cid]; ok && e.ExecID == execID {
		if e.State == PoolStateBusy {
			p.markFreedLocked(e.PoolKey)
		}
		e.State = PoolStateIdle
		if e.TokenExecID == "" {
			e.TokenExecID = execID
		}
		e.ExecID = ""
		e.LastUsedAt = p.now()
		e.StateChangedAt = e.LastUsedAt
		p.indexIdle(e.ID, e.PoolKey)
	}
}

// Sweep returns every idle entry idle for at least the idle timeout, plus
// any idle entry whose container passed MaxPooledContainerAge — an aged
// container retires on its next idle window so its retained creator token
// (the egress proxy credential) cannot live forever on a hot container.
// The caller (Manager.SweepLoop) stops, cleans up and unregisters them.
// Busy entries and fresh idle entries are never collected.
func (p *PoolManager) Sweep(now time.Time) []poolEntry {
	p.mu.Lock()
	defer p.mu.Unlock()
	var stale []poolEntry
	for cid, e := range p.byID {
		if e.State != PoolStateIdle {
			continue
		}
		aged := !e.CreatedAt.IsZero() && now.Sub(e.CreatedAt) >= MaxPooledContainerAge
		if !aged && now.Sub(e.LastUsedAt) < p.idleTimeout {
			continue
		}
		stale = append(stale, *e)
		p.unindexIdle(cid, e.PoolKey)
		delete(p.byID, cid)
		// ReleaseToIdle keeps the last execution's owner mapping alive for
		// IsIdle; once the container is collected that mapping is dead weight
		// (the drained execution survives until process exit otherwise) — purge
		// every owner entry pointing at the removed container.
		p.purgeOwnerByContainer(cid)
	}
	return stale
}

// TakeAll empties the pool and returns the IDs of the containers it held.
func (p *PoolManager) TakeAll() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	ids := make([]string, 0, len(p.byID))
	for cid, e := range p.byID {
		ids = append(ids, cid)
		if e.State == PoolStateIdle {
			p.unindexIdle(cid, e.PoolKey)
		}
		delete(p.byID, cid)
		p.purgeOwnerByContainer(cid)
	}
	return ids
}

// purgeOwnerByContainer removes every owner[execID] mapping pointing at cid
// (must hold p.mu). Deleting map entries during range is safe in Go.
func (p *PoolManager) purgeOwnerByContainer(cid string) {
	for execID, ownerCid := range p.owner {
		if ownerCid == cid {
			delete(p.owner, execID)
		}
	}
}

// Evict force-removes the container owned by execID regardless of state
// (connector stream died / sweep). Returns the container ID or "".
func (p *PoolManager) Evict(execID string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	cid, ok := p.owner[execID]
	if !ok {
		return ""
	}
	e, ok := p.byID[cid]
	if !ok {
		return ""
	}
	if e.State == PoolStateIdle {
		p.unindexIdle(cid, e.PoolKey)
	} else {
		p.markFreedLocked(e.PoolKey)
	}
	delete(p.byID, cid)
	delete(p.owner, execID)
	// The container can also be mapped under a PREVIOUS execution's ID
	// (re-acquire / adopt-fail path): purge every owner entry pointing at it
	// so Evict never leaves a stale routing behind.
	p.purgeOwnerByContainer(cid)
	return cid
}

// handedBack reports whether container cid is pooled but no longer execID's.
func (p *PoolManager) handedBack(cid, execID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	e, ok := p.byID[cid]
	return ok && e.ExecID != execID
}

// Tracks reports whether the pool still holds container cid, idle or busy.
func (p *PoolManager) Tracks(cid string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, ok := p.byID[cid]
	return ok
}

// CreatingExec returns the TokenExecID (token-owning creator) of the
// container currently backing execID, or "" when unknown.
func (p *PoolManager) CreatingExec(execID string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	cid, ok := p.owner[execID]
	if !ok {
		return ""
	}
	if e, ok := p.byID[cid]; ok {
		return e.TokenExecID
	}
	return ""
}

// CreatingExecs lists every pooled container's token-owning creator for
// gcEgressTokens.
func (p *PoolManager) CreatingExecs() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []string
	for _, e := range p.byID {
		if e.TokenExecID != "" {
			out = append(out, e.TokenExecID)
		}
	}
	return out
}

// CurrentExecForToken resolves the live execution label for proxy traffic
// authenticated by a retained creator token: the container that carries
// TokenExecID reports its current owner (busy) or the creator itself
// (idle between executions). "" when no pooled container carries it.
func (p *PoolManager) CurrentExecForToken(creator string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, e := range p.byID {
		if e.TokenExecID == creator {
			if e.ExecID != "" {
				return e.ExecID
			}
			return creator
		}
	}
	return ""
}

// IsIdle reports whether the container backing execID is idle (no execution in
// flight). The job goroutine uses it to skip health checks while a reused
// container sits between executions.
func (p *PoolManager) IsIdle(execID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	cid, ok := p.owner[execID]
	if !ok {
		return false
	}
	e, ok := p.byID[cid]
	return ok && e.State == PoolStateIdle
}

// markFreedLocked records that a busy slot of key was freed (must hold mu).
func (p *PoolManager) markFreedLocked(key string) {
	p.freedByKey[key]++
	p.freedTotal++
	p.wakeWaitersLocked()
}

// wakeWaitersLocked wakes every queued job, of any image: a slot of one image
// can also be the node budget another one waits for (must hold mu).
func (p *PoolManager) wakeWaitersLocked() {
	close(p.slotFreed)
	p.slotFreed = make(chan struct{})
}

// SlotFreed returns a channel that closes the next time capacity frees up. Take
// it before asking for a slot, so one freed right after a refusal is not missed.
func (p *PoolManager) SlotFreed() <-chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.slotFreed
}

// FreedSlots reports how many busy slots have been freed for poolKey and
// node-wide since the pool was created. Monotonic; only changes matter.
func (p *PoolManager) FreedSlots(poolKey string) (image, node uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.freedByKey[normalizePoolKey(poolKey)], p.freedTotal
}

// busyCount reports how many containers of a pool key are currently busy.
// The Phase 3 replica policy caps this per image (ReserveReplica).
func (p *PoolManager) busyCount(poolKey string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.busyCountLocked(normalizePoolKey(poolKey))
}

// busyCountLocked counts busy containers of one pool key (must hold mu).
func (p *PoolManager) busyCountLocked(key string) int {
	n := 0
	for _, e := range p.byID {
		if e.PoolKey == key && e.State == PoolStateBusy {
			n++
		}
	}
	return n
}

// pendingCountLocked counts in-flight creations for one pool key (must hold mu).
func (p *PoolManager) pendingCountLocked(key string) int {
	n := 0
	for _, r := range p.pendingReplicas {
		if r.poolKey == key {
			n++
		}
	}
	return n
}

// creating reports whether a container of the pool key, or any with node, is
// being created.
func (p *PoolManager) creating(key string, node bool) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.pendingCountLocked(key) > 0 || node && len(p.pendingReplicas) > 0
}

// busyResourcesLocked sums the declared limits of every busy container — the
// capacity already reserved on the node (must hold mu).
func (p *PoolManager) busyResourcesLocked() (cpuMillis, memBytes int) {
	for _, e := range p.byID {
		if e.State == PoolStateBusy {
			cpuMillis += e.CPURequestMillis
			memBytes += e.MemRequestBytes
		}
	}
	return cpuMillis, memBytes
}

// pendingResourcesLocked sums the reservations still in flight (must hold mu).
func (p *PoolManager) pendingResourcesLocked() (cpuMillis, memBytes int) {
	for _, r := range p.pendingReplicas {
		cpuMillis += r.cpuMillis
		memBytes += r.memBytes
	}
	return cpuMillis, memBytes
}

// SetResourceBudget sets the node's allocatable CPU (millicores) and memory
// (bytes) available to connector containers; 0 disables that dimension. The
// caller passes a headroom-adjusted share of the node total (leaving room for
// the worker, its legacy tool processes and the OS). Call once at startup,
// before Submit.
func (p *PoolManager) SetResourceBudget(cpuMillis, memBytes int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cpuBudgetMillis = cpuMillis
	p.memBudgetBytes = memBytes
}

// maxWaitingJobs bounds the claimed jobs without a container: those of one image
// may all wait for each other, while another worker could run them.
const maxWaitingJobs = 16

// maxStalledJobs bounds them with the stalled ones, for a core that does not
// know skip_tools and keeps handing out more.
const maxStalledJobs = 4 * maxWaitingJobs

// WaitForImage adds n to the number of jobs that wait for their own image,
// whatever resources are free.
func (p *PoolManager) WaitForImage(n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.imageWaits += n
}

// StallJob adds n to the number of tool's jobs that saw no slot of their image
// free up for long, or found no room on the node for long. They leave their
// places to other tools' jobs, and the worker claims no more of that tool. Call
// WaitForImage for them too.
func (p *PoolManager) StallJob(tool string, n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stalled[tool] += n; p.stalled[tool] == 0 {
		delete(p.stalled, tool)
	}
}

// HoldClaims adds n to the number of jobs that found no room for long because
// later ones took it. While there is one, the worker claims nothing more, so the
// room it needs comes free.
func (p *PoolManager) HoldClaims(n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.claimHolds += n
}

// overtaken reports whether a request would fit beside the containers that were
// busy at since and still are. One that has to wait for those anyway gains
// nothing from an idle rest.
func (p *PoolManager) overtaken(r replicaRequest, since time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	cpu, mem := 0, 0
	for _, e := range p.byID {
		if e.State == PoolStateBusy && !e.StateChangedAt.After(since) {
			cpu += e.CPURequestMillis
			mem += e.MemRequestBytes
		}
	}
	return p.fitsLocked(cpu, mem, r.cpuMillis, r.memBytes)
}

// StalledTools returns the tools with stalled jobs.
func (p *PoolManager) StalledTools() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Collect(maps.Keys(p.stalled))
}

// StalledJobs returns how many jobs are stalled.
func (p *PoolManager) StalledJobs() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.stalledJobsLocked()
}

func (p *PoolManager) stalledJobsLocked() int {
	total := 0
	for _, n := range p.stalled {
		total += n
	}
	return total
}

// roomFor returns how many jobs of the estimated size fit into free. The
// smallest tools need half of it, so a rest of that size still counts as one.
func roomFor(free, estimate int) int {
	if free < estimate && free >= estimate/2 {
		return 1
	}
	return free / estimate
}

// Available estimates how many more registry jobs the node budget has room for,
// given the number the worker already claimed. What a job needs is known only
// once it is claimed, so each is taken to need the default request. A claimed
// job without a container (pulling, queued, delivering its result) holds no
// resources yet and is counted at that estimate too, unless it waits for
// its own image: other images can use the room meanwhile.
func (p *PoolManager) Available(claimed int) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.claimHolds > 0 {
		return 0
	}
	waiting := claimed
	for _, e := range p.byID {
		if e.State == PoolStateBusy && !isAgentPoolKey(e.PoolKey) {
			waiting--
		}
	}
	for _, r := range p.pendingReplicas {
		if !isAgentPoolKey(r.poolKey) {
			waiting--
		}
	}
	busyCPU, busyMem := p.busyResourcesLocked()
	pendCPU, pendMem := p.pendingResourcesLocked()
	fits := math.MaxInt
	if p.cpuBudgetMillis > 0 {
		fits = roomFor(p.cpuBudgetMillis-busyCPU-pendCPU, defaultCPURequestMillis)
	}
	if p.memBudgetBytes > 0 {
		fits = min(fits, roomFor(p.memBudgetBytes-busyMem-pendMem, defaultMemRequestBytes))
	}
	waiting = max(0, waiting)
	return max(0, min(
		fits-max(0, waiting-p.imageWaits),
		maxWaitingJobs-max(0, waiting-p.stalledJobsLocked()),
		maxStalledJobs-waiting,
	))
}

// ReserveReplica atomically checks the per-image replica quota AND the node
// resource budget, then reserves a creation slot for token (the execution ID).
//
// Admission is resource-based: the declared limits of every running container
// plus the candidate must fit within the node budget, so a burst of large-memory
// images cannot exhaust RAM. Reserving under mu BEFORE the slow, lock-free
// runtime Create is what closes the race that let every concurrent Submit pass
// the old check-then-create window and each spawn a container. Returns false
// when a limit is reached; the caller refuses with ErrPoolExhausted.
func (p *PoolManager) ReserveReplica(token, poolKey string, cpuMillis, memBytes int) bool {
	return p.reserveReplica(token, poolKey, cpuMillis, memBytes) == nil
}

// reserveReplica is ReserveReplica with the refusal reason: ErrPoolExhausted
// for the per-image cap, ErrNodeBudgetExhausted for the node budget. Agent-lane
// keys skip the per-image cap; only the node budget guards them.
func (p *PoolManager) reserveReplica(token, poolKey string, cpuMillis, memBytes int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := normalizePoolKey(poolKey)
	if err := p.admitLocked(key, cpuMillis, memBytes); err != nil {
		return err
	}
	p.pendingReplicas[token] = replicaRequest{poolKey: key, cpuMillis: cpuMillis, memBytes: memBytes}
	return nil
}

// admitLocked reports whether one more running container of key stays within the
// per-image cap and the node budget (must hold mu).
func (p *PoolManager) admitLocked(key string, cpuMillis, memBytes int) error {
	if !isAgentPoolKey(key) && p.maxReplicasPerImage > 0 &&
		p.busyCountLocked(key)+p.pendingCountLocked(key) >= p.maxReplicasPerImage {
		return ErrPoolExhausted
	}
	busyCPU, busyMem := p.busyResourcesLocked()
	pendCPU, pendMem := p.pendingResourcesLocked()
	if !p.fitsLocked(busyCPU+pendCPU, busyMem+pendMem, cpuMillis, memBytes) {
		return ErrNodeBudgetExhausted
	}
	return nil
}

// fitsLocked reports whether a request fits the node budget beside what is used
// (must hold mu).
func (p *PoolManager) fitsLocked(usedCPU, usedMem, cpuMillis, memBytes int) bool {
	if usedCPU+usedMem == 0 {
		return true // nothing to wait for: a job over the budget would never start
	}
	return (p.cpuBudgetMillis <= 0 || usedCPU+cpuMillis <= p.cpuBudgetMillis) &&
		(p.memBudgetBytes <= 0 || usedMem+memBytes <= p.memBudgetBytes)
}

// ReleaseReplica releases the reservation held by token — whether the creation
// succeeded (Add recorded the busy container) or Create/Start failed.
func (p *PoolManager) ReleaseReplica(token string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.pendingReplicas[token]; !ok {
		return
	}
	delete(p.pendingReplicas, token)
	// Add may have taken the reservation over; a woken job then just asks again.
	p.wakeWaitersLocked()
}

package runtime

import (
	"context"
	"time"

	"oasm-worker/internal/egress/upstream"
)

// JobSpec is the single source used everywhere.
type JobSpec struct {
	Tool    string
	Image   string // REQUIRED: resolved by Core from manifest.json
	Version string
	Inputs  map[string]any
	Limits  map[string]any
	TraceID string
	Config  map[string]any // connector config profile passed through from proto
	JobID   string         // proto Job ID, distinct from Tool name
	// ExecID is the worker-side execution identity (Manager's exec-N). It is
	// injected as the container's EXECUTION_ID env so the connector registers
	// under the same ID the proxy queues ExecuteJob under. Empty (direct
	// runtime users) keeps the legacy behavior: DockerRuntime generates a
	// random hex ID.
	ExecID string
	// PoolKey is the normalized (lowercase) container image the Manager
	// resolves; the Docker runtime uses it for the oasm.pool_key label and for
	// the registry segment of the container name
	// (oasm-<tool-slug>-<registry-slug>-<rand4>). Empty for direct runtime
	// users, which fall back to the image.
	PoolKey string
	// Lane is "agent" for jobs an AI agent pushed over the agent stream, empty
	// for registry jobs. Agent jobs get their own warm-pool key so the two lanes
	// never share containers or per-image replica counts.
	Lane string
	// ConnectorToken is the per-execution single-use connector auth token. It
	// is injected as the container's WORKER_TOKEN env so the Register
	// handshake authenticates against this execution only. Empty keeps the
	// legacy shared-secret behavior (backend compatibility).
	ConnectorToken string
	// WorkerID is the owning worker's identity fingerprint
	// (grpcclient.OwnerID(): hash of the persisted join token — never the
	// raw secret). Stamped as the oasm.worker_id container
	// label so a restarted worker's ReconcileOrphans can tell its own orphans
	// from a sibling worker's live containers on a shared engine. Empty
	// (direct runtime users) → label omitted → never tier-2 removable by
	// another worker.
	WorkerID string
	// DirectEgress (manifest egress: direct) skips the egress proxy: raw
	// TCP/UDP probes (port scanners) cannot go through it.
	DirectEgress bool
	// WorkspaceID is the job's workspace (proto Job.workspace_id). A warm
	// container is reused only for jobs of the workspace it was created for.
	WorkspaceID string
	// ConfigInband (manifest configInband) means the connector reads Config
	// from ExecuteJob, so it stays out of the container env (OASM_CONFIG).
	ConfigInband bool
	// Upstream is the workspace's ordered upstream proxy list the egress
	// proxy chains this execution through; empty = direct. Kept in an
	// exported field so upstream.Proxy's redacting formatters apply; never
	// log a whole JobSpec. The container itself never sees it.
	Upstream []upstream.Proxy
	// UpstreamRouted marks a spec whose execution has an upstream route. The
	// Manager strips Upstream before Create (the runtime must never hold the
	// credentials), so this credential-free flag is what Create checks.
	UpstreamRouted bool
	// PublicOnly limits the execution's egress to public addresses, ignoring
	// WORKER_EGRESS_ALLOW (agent browser sessions on a sandboxed worker). The
	// egress proxy enforces it per token, so it requires proxied egress.
	PublicOnly bool
	// Exclusive marks a container that serves this execution only: it never
	// takes over a warm container, and its release removes it instead of
	// returning it to the pool (agent browser sessions).
	Exclusive bool
	// NoConnector marks a container that never speaks the connector protocol
	// (agent browser sessions, which load arbitrary pages). It gets no
	// connector-gateway env (WORKER_GRPC_*, WORKER_TOKEN, EXECUTION_ID) and the
	// gateway refuses any Register for its execution; its token stays the
	// egress proxy credential. Requires Exclusive, so the container never
	// returns to the warm pool.
	NoConnector bool
	// Env is added to the container env.
	Env []string
	// Labels are added to the container labels; they never replace the
	// worker's own (oasm-managed, oasm.worker_id, ...).
	Labels map[string]string
	// ProxyEnv, when set, names the only variable that carries the egress
	// proxy (a socks5h URL with the execution token). The standard proxy
	// variables and the NO_PROXY bypass list are left out, so nothing in the
	// container can reach the worker's own ports directly. Requires proxied
	// egress on an internal connector network.
	ProxyEnv string
}

type RuntimeOpts struct {
	CPU            int
	Memory         int
	TimeoutSeconds int
	TraceID        string
}

type Handle struct {
	ID        string
	Name      string
	CreatedAt time.Time
	Labels    map[string]string
	// LogsSince leaves out what the container logged for earlier jobs; zero
	// = nothing left out.
	LogsSince time.Time
}

type InspectResult struct {
	Running    bool
	Status     string
	ExitCode   int
	OOMKilled  bool
	StartedAt  time.Time
	FinishedAt time.Time
	Error      string
	// Health is the container's healthcheck status: "", "starting",
	// "healthy" or "unhealthy". Empty = no healthcheck configured (unknown);
	// the worker health monitor keys startup failures off "unhealthy" and
	// non-zero exit codes instead.
	Health string
	// Addr is the container's IP on the connector network (else on its only
	// network); empty when it has none.
	Addr string
}

type ExecutionRuntime interface {
	// Create creates and starts a container. A handle returned with an error
	// names a container it left behind: the caller has to Cleanup it.
	Create(ctx context.Context, spec JobSpec, opts RuntimeOpts) (Handle, error)
	Start(ctx context.Context, h Handle) error
	Stop(ctx context.Context, h Handle) error
	Cancel(ctx context.Context, h Handle) error
	Inspect(ctx context.Context, h Handle) (InspectResult, error)
	Logs(ctx context.Context, h Handle) (<-chan []byte, error)
	// Cleanup force-removes the container; one that is already gone is no error.
	Cleanup(ctx context.Context, h Handle) error
}

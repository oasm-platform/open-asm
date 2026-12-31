package grpcclient

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/keepalive"
	"oasm-worker/internal/config"
	"oasm-worker/internal/filelock"
	jobRegistryPb "oasm-worker/internal/gen/jobs_registry"
	workerPb "oasm-worker/internal/gen/workers"
	"oasm-worker/internal/security"
)

// tokenFileName is the persisted worker token's file name inside the per-user
// data dir (~/.oasm). Override with the WORKER_TOKEN_FILE environment variable.
const tokenFileName = ".worker-token"

// Client wraps the gRPC connection to core-api and the generated service
// stubs, attaching the worker token via PerRPCCredentials on every call.
type Client struct {
	conn              *grpc.ClientConn
	apiKey            string
	runMode           string // "cli", "node", or "" (unknown)
	name              string // WORKER_NAME; empty = OS hostname
	logger            Logger
	auth              *tokenAuth
	telemetryProvider TelemetryProvider
	telemetrySequence atomic.Uint64

	// tokenFile is where the worker token is persisted across restarts so a
	// rejoin can recover the same worker identity (core matches on the token).
	tokenFile string
	// tokenLock holds tokenFile's slot so no concurrent worker sharing the
	// location resumes the same identity (see claimTokenFile). Nil = unlocked.
	tokenLock *filelock.Lock
	// encKey is the worker's HPKE key, stored at tokenFile+".key". Its public
	// half goes out on Join and core-api seals job secrets to it (Job.sealed).
	// Nil when it cannot be stored: the worker then gets secrets in the clear.
	encKey *security.EncryptionKey

	workers workerPb.WorkersServiceClient
	jobs    jobRegistryPb.JobsRegistryServiceClient

	mu       sync.RWMutex
	workerID string

	// claimMu orders claims against Join: a claim holds it shared from its
	// request until its jobs are recorded in running, Join holds it exclusive
	// while it reports running. So no job core marked IN_PROGRESS for this
	// worker is missing from the list core keeps on rejoin.
	claimMu sync.RWMutex
	// running counts, per job id, the claims whose slot is not released yet;
	// Join reports the ids (JoinRequest.running_job_ids). A count because a
	// re-run keeps the id and can be claimed while the earlier run still
	// drains. Guarded by runningMu.
	runningMu sync.Mutex
	running   map[string]int
	// claimTimeout bounds one claim RPC: Join waits for claims in flight.
	claimTimeout time.Duration // default 30s

	// Unexported for test control (same-package tests only).
	connectBaseDelay time.Duration // default 2s
	connectMaxDelay  time.Duration // default 30s
	reconnectDelay   time.Duration // default 1s

	telemetryBaseDelay   time.Duration // default 1s
	telemetryMaxDelay    time.Duration // default 30s
	telemetryCallTimeout time.Duration // default 3s

	// streamCancel handles a job cancellation pushed by core-api over the
	// bidirectional stream. Set once at startup (before Connect); nil means the
	// stream is still opened but cancels are ignored.
	streamCancelMu sync.RWMutex
	streamCancel   StreamCancelFunc

	// jobsAvailable carries core-api's "jobs are claimable" hints to the job
	// poller. Capacity 1 coalesces a burst into one pending wake-up.
	jobsAvailable chan struct{}

	// agentSandbox is advertised on RemoteExecuteSubscribe (x-agent-sandbox)
	// when agent shell commands run in a per-session sandbox container.
	agentSandbox atomic.Bool
	// upstreamProxy is advertised on Join (JoinRequest.upstream_proxy).
	upstreamProxy atomic.Bool
	// obscuraBrowser is advertised on Join (JoinRequest.obscura_browser).
	obscuraBrowser atomic.Bool

	// preinstalledImages is the last JoinResponse.preinstalled_images, handed
	// to onJoined after each successful join. Guarded by mu.
	preinstalledImages []string
	onJoined           func(images []string)
}

// WithTLS makes NewClient dial core-api over TLS. It overrides the default
// plaintext credentials because later dial options win.
func WithTLS(creds credentials.TransportCredentials) grpc.DialOption {
	return grpc.WithTransportCredentials(creds)
}

// maxRecvMsgBytes mirrors core-api's maxSendMessageLength (core-api/src/main.ts).
const maxRecvMsgBytes = 64 * 1024 * 1024

// keepaliveParams make gRPC ping a silent connection and leave it without an
// answer: nothing else tells the worker that the network dropped it. Core sends
// something every 10 s, so a working one is hardly ever pinged. A variable so
// tests can shorten it.
var keepaliveParams = keepalive.ClientParameters{Time: 20 * time.Second, Timeout: 20 * time.Second}

// NewClient validates the required configuration and creates a lazily-dialing
// gRPC client for the core-api server. A worker token persisted by a previous
// run is loaded here (before Connect) so the first Join can rejoin with the
// same identity; a missing file just means the server assigns a new one.
func NewClient(apiKey, grpcHost string, logger Logger, dialOpts ...grpc.DialOption) (*Client, error) {
	if apiKey == "" {
		return nil, fmt.Errorf("api key must not be empty")
	}
	if grpcHost == "" {
		return nil, fmt.Errorf("grpc host must not be empty")
	}
	if logger == nil {
		return nil, fmt.Errorf("logger must not be nil")
	}

	auth := &tokenAuth{}
	// The default grows to 2 min. A core that is back sweeps the workers it has
	// not heard from after 60 s and starts their jobs over.
	redial := backoff.DefaultConfig
	redial.MaxDelay = 5 * time.Second
	opts := []grpc.DialOption{
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithPerRPCCredentials(auth),
		// Match core-api's 64 MB send limit: a claimed batch of custom-template
		// jobs (presigned URLs per job) outgrows gRPC's 4 MB default.
		grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(maxRecvMsgBytes)),
		grpc.WithConnectParams(grpc.ConnectParams{Backoff: redial, MinConnectTimeout: 20 * time.Second}),
		grpc.WithKeepaliveParams(keepaliveParams),
	}
	opts = append(opts, dialOpts...)

	conn, err := grpc.NewClient(grpcHost, opts...)
	if err != nil {
		return nil, fmt.Errorf("dial grpc server %s: %w", grpcHost, err)
	}

	c := &Client{
		conn:                 conn,
		apiKey:               apiKey,
		logger:               logger,
		auth:                 auth,
		workers:              workerPb.NewWorkersServiceClient(conn),
		jobs:                 jobRegistryPb.NewJobsRegistryServiceClient(conn),
		connectBaseDelay:     2 * time.Second,
		connectMaxDelay:      30 * time.Second,
		reconnectDelay:       1 * time.Second,
		telemetryBaseDelay:   1 * time.Second,
		telemetryMaxDelay:    30 * time.Second,
		telemetryCallTimeout: 3 * time.Second,
		jobsAvailable:        make(chan struct{}, 1),
		running:              make(map[string]int),
		claimTimeout:         30 * time.Second,
	}

	c.tokenFile, c.tokenLock = claimTokenFile(resolveTokenFilePath(), logger)
	if tok := readTokenFile(c.tokenFile); tok != "" {
		auth.setToken(tok)
		logger.Verbose("resumed worker token from %s", c.tokenFile)
	} else {
		// First ever run (or a lost file). Core's autoCleanupWorkersAndJobs
		// reaps any orphaned IN_PROGRESS jobs, so a fresh identity is safe.
		logger.Warning("no worker token file at %s — will register as a NEW worker on join (core auto-cleanup reaps orphaned jobs)", c.tokenFile)
	}
	if c.encKey, err = security.LoadOrCreateEncryptionKey(c.tokenFile + ".key"); err != nil {
		logger.Warning("no encryption key (%v) — job secrets will arrive unsealed", err)
	}

	return c, nil
}

// EncryptionPublicKey is the key sent on Join, or nil without one.
func (c *Client) EncryptionPublicKey() []byte {
	if c.encKey == nil {
		return nil
	}
	return c.encKey.PublicKey()
}

// OpenJobSecrets opens a job's sealed config, secret inputs and upstream
// proxies (Job.sealed). All are empty when the job carries no sealed bundle.
func (c *Client) OpenJobSecrets(job *jobRegistryPb.Job) (security.JobSecrets, error) {
	sealed := job.GetSealed()
	if sealed == nil {
		return security.JobSecrets{}, nil
	}
	if c.encKey == nil {
		return security.JobSecrets{}, fmt.Errorf("job %s is sealed but this worker holds no encryption key", job.GetId())
	}
	return c.encKey.OpenJobSecrets(sealed.GetEnc(), sealed.GetCiphertext(), job.GetId(), c.WorkerID())
}

// resolveTokenFilePath returns WORKER_TOKEN_FILE when set, otherwise the
// per-user default (~/.oasm/.worker-token).
func resolveTokenFilePath() string {
	if p := os.Getenv("WORKER_TOKEN_FILE"); p != "" {
		return p
	}
	return config.DataPath(tokenFileName)
}

// maxTokenSlots bounds how many live workers can share one token location:
// replicas of a scaled compose service on one state volume, or several worker
// processes run by one user.
const maxTokenSlots = 64

// claimTokenFile picks this process's token file: the first slot of base whose
// lock no live worker holds. Slot 0 is base itself, so a lone worker keeps
// resuming its existing identity; slot n is base.n. The lock is held until
// Close or process exit. Without it, workers sharing the location would resume
// the SAME identity, and a restarting one's orphan reconcile would remove its
// siblings' running connectors as its own. Any failure other than contention
// (e.g. a read-only dir) falls back to base unlocked — the historic behavior.
func claimTokenFile(base string, logger Logger) (string, *filelock.Lock) {
	if err := os.MkdirAll(filepath.Dir(base), 0o700); err != nil {
		logger.Warning("cannot lock a worker token slot next to %s (%v) — using it unlocked", base, err)
		return base, nil
	}
	for i := 0; i < maxTokenSlots; i++ {
		path := base
		if i > 0 {
			path = fmt.Sprintf("%s.%d", base, i)
		}
		lock, err := filelock.TryLock(path + ".lock")
		if errors.Is(err, filelock.ErrLocked) {
			continue
		}
		if err != nil {
			logger.Warning("cannot lock worker token slot %s (%v) — using %s unlocked", path, err, base)
			return base, nil
		}
		if i > 0 {
			logger.Info("worker token slot %d (%s): another worker holds the lower slots", i, path)
		}
		return path, lock
	}
	logger.Warning("all %d worker token slots of %s are held — using it unlocked", maxTokenSlots, base)
	return base, nil
}

// readTokenFile returns the trimmed worker token from path, or "" when the
// file is missing or empty (both states mean "no identity to resume").
func readTokenFile(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// Close closes the underlying gRPC connection and releases the token slot.
func (c *Client) Close() error {
	_ = c.tokenLock.Unlock()
	if c.conn != nil {
		return c.conn.Close()
	}
	return nil
}

// WorkerID returns the ID assigned to this worker by the server.
func (c *Client) WorkerID() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.workerID
}

// workersClient returns the WorkersService stub.
func (c *Client) workersClient() workerPb.WorkersServiceClient { return c.workers }

// jobsClient returns the JobsRegistryService stub.
func (c *Client) jobsClient() jobRegistryPb.JobsRegistryServiceClient { return c.jobs }

// SetStreamCancelHandler registers the callback invoked when core-api asks this
// worker to stop a job over the bidirectional stream. Must be called before
// Connect; passing nil disables cancel handling.
func (c *Client) SetStreamCancelHandler(fn StreamCancelFunc) {
	c.streamCancelMu.Lock()
	defer c.streamCancelMu.Unlock()
	c.streamCancel = fn
}

func (c *Client) streamCancelHandler() StreamCancelFunc {
	c.streamCancelMu.RLock()
	defer c.streamCancelMu.RUnlock()
	return c.streamCancel
}

// JobsAvailable fires when core-api hints that new jobs may be claimable, so
// the poller can claim now instead of waiting out its idle backoff.
func (c *Client) JobsAvailable() <-chan struct{} {
	return c.jobsAvailable
}

// SetRunMode stores the worker run mode ("cli", "node", or "") which is
// sent in metadata during Join. Must be called before Connect.
func (c *Client) SetRunMode(mode string) {
	c.runMode = mode
}

// SetName stores the operator-chosen worker name (WORKER_NAME) sent in
// metadata during Join and stream Register. Blank keeps the OS hostname.
// Must be called before Connect.
func (c *Client) SetName(name string) {
	c.name = strings.TrimSpace(name)
}

// workerName is the name reported to core-api: the configured name when set,
// otherwise the OS hostname.
func (c *Client) workerName() (string, error) {
	if c.name != "" {
		return c.name, nil
	}
	return os.Hostname()
}

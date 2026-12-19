package worker

import (
	"context"
	"fmt"
	"net"
	"oasm-worker/internal/buildinfo"
	"oasm-worker/internal/config"
	"oasm-worker/internal/connector"
	"oasm-worker/internal/dnsresolver"
	"oasm-worker/internal/egress"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
	"oasm-worker/internal/sysresources"
	"oasm-worker/internal/telemetry"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"google.golang.org/grpc"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/gen/workers"

	"oasm-worker/internal/grpcclient"
)

var (
	activeJobsMu sync.RWMutex
	activeJobs   = make(map[string]struct{})
)

// connectorResourceHeadroom is the share of the node's CPU/RAM the worker will
// reserve for connector containers. The rest is left for the worker itself, its
// legacy (in-process) tool jobs and the OS. Admission then uses each container's
// declared manifest limit as its request, so a burst of memory-heavy images
// (e.g. nuclei 4GiB) cannot exhaust RAM.
const connectorResourceHeadroom = 0.8

// egressHostOf splits the dial host out of a resolved host:port address for
// the egress deny list (the own callback address is never a valid target).
func egressHostOf(addr string) string {
	if h, _, err := net.SplitHostPort(addr); err == nil {
		return h
	}
	return addr
}

func connectInternalNetwork(ctx context.Context, grpcClient *grpcclient.Client, network string, events chan<- TuiEvent) error {
	log := NewTuiLogger(events, "Network")

	networkInfos, err := GetNetworkInfos(log)
	if err != nil {
		return fmt.Errorf("failed to get network infos: %w", err)
	}

	var networkInterfaces []*workers.NetworkInterfaceMessage
	for _, info := range networkInfos {
		networkInterfaces = append(networkInterfaces, &workers.NetworkInterfaceMessage{
			InterfaceName: info.Interface,
			IpAddress:     info.IP,
			Cidr:          info.CIDR,
			GatewayIp:     info.GatewayIP,
			GatewayMac:    info.GatewayMAC,
		})
	}

	if err := grpcClient.ConnectInternalNetwork(ctx, network, networkInterfaces); err != nil {
		return err
	}

	return nil
}

func Start(ctx context.Context, cfg *config.Config, events chan<- TuiEvent) {
	log := NewTuiLogger(events, "System")
	screenshotLog = NewTuiLogger(events, "Screenshot")

	var dialOpts []grpc.DialOption
	if cfg.TLS.Enabled {
		dialOpts = append(dialOpts, grpcclient.WithTLS())
	}
	grpcClient, err := grpcclient.NewClient(cfg.ApiKey, fmt.Sprintf("%s:%d", cfg.GrpcHost, cfg.GrpcPort), log, dialOpts...)
	if err != nil {
		log.ErrorE("Failed to create OASM client", err)
		return
	}
	grpcClient.SetRunMode(cfg.Mode)
	grpcClient.SetName(cfg.Name)

	// ponytail: lazy browser singleton — avoids ~300MB chromium resident when no screenshot jobs.
	var (
		browserOnce    sync.Once
		lazyBrowser    *rod.Browser
		lazyLauncher   *launcher.Launcher
		browserInitErr error
	)
	getBrowser := func() (*rod.Browser, error) {
		browserOnce.Do(func() {
			log.Info("Initializing headless browser (lazy)...")
			lazyBrowser, lazyLauncher, browserInitErr = launchBrowser(log)
		})
		if browserInitErr != nil {
			return nil, browserInitErr
		}
		if lazyBrowser == nil {
			return nil, fmt.Errorf("browser not initialized")
		}
		return lazyBrowser, nil
	}

	// Agent browser sessions: own Chromium, separate from screenshot jobs, and
	// outlive remote execute stream reconnects.
	// proxiedOnly: some agent Chromium sessions get a proxy as their egress
	// policy (shared worker, or fallbacks from Obscura), so WebRTC must not
	// send UDP around it. Set before Connect; read at the lazy launch.
	proxiedOnly := cfg.AgentSandbox
	agentBrowser := newAgentBrowsers(log, func() (*rod.Browser, func(), error) {
		log.Info("Initializing agent browser (lazy)...")
		b, l, err := launchBrowser(log, agentBrowserFlags(proxiedOnly))
		if err != nil {
			return nil, nil, err
		}
		return b, func() {
			// Bounded: a hung Chromium must not stall the relaunch or exit.
			cctx, cancel := context.WithTimeout(context.Background(), browserCleanupTimeout)
			defer cancel()
			_ = b.Context(cctx).Close()
			l.Kill()
			l.Cleanup()
		}, nil
	})
	// A sandboxed worker may serve other workspaces, and its local network is
	// not theirs to browse: sessions there reach only public addresses.
	agentBrowser.publicOnly = cfg.AgentSandbox

	workspaceRoot, err := filepath.Abs(cfg.WorkspaceRoot)
	if err != nil {
		log.ErrorE("Failed to resolve workspace root", err)
		return
	}

	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		log.ErrorE("Failed to create workspace root", err)
		return
	}

	toolPath, err := filepath.Abs(cfg.ToolPath)
	if err != nil {
		log.ErrorE("Failed to resolve tool path", err)
		return
	}
	// Nothing is downloaded into it any more, but agent host commands put it on
	// PATH and the agent sandbox bind-mounts it, so it must exist.
	if err := os.MkdirAll(toolPath, 0o755); err != nil {
		log.ErrorE("Failed to create tool path", err)
		return
	}

	if dns := strings.TrimSpace(cfg.DNSResolvers); dns != "" && !strings.EqualFold(dns, dnsresolver.Off) {
		if _, err := dnsresolver.ParseOverride(dns); err != nil {
			log.ErrorE("Invalid WORKER_DNS_RESOLVERS", err)
			return
		}
	}

	browserBackendName, err := config.BrowserBackend(*cfg)
	if err != nil {
		log.ErrorE("Invalid WORKER_BROWSER_BACKEND", err)
		return
	}
	agentBrowser.image = strings.TrimSpace(cfg.BrowserImage)

	ready := make(chan bool, 1)
	workerCtx, workerCancel := context.WithCancel(context.Background())
	defer workerCancel()

	// proxy and mgr are initialized after connector server setup but declared
	// here so the pollLoop closure can capture them by reference.
	var (
		proxy             *connector.Proxy
		mgr               *execution.Manager
		telemetryProvider *telemetry.Provider
		// agentSandbox/cmdSandbox decide where agent shell commands run; set
		// before Connect, read by the remote execute handler after it.
		agentSandbox    *runtime.AgentSandbox
		agentSandboxErr error
		cmdSandbox      agentCommandSandbox
		// agentEgress routes host agent commands through the egress proxy;
		// nil (no egress server) keeps them on direct egress.
		agentEgress *agentProxy
		// upstreamIn/upstreamRT decide the upstream proxy capability, fixed
		// before Connect for the life of the process.
		upstreamIn = capabilityInputs{Mode: cfg.Mode, ConnectorNetwork: cfg.ConnectorNetwork}
		upstreamRT *runtime.DockerRuntime
		// prePull pulls core's preinstalled images after each join, and an
		// agent's Obscura image on demand (nil without Docker).
		prePull *prePuller
	)

	semaphore := make(chan struct{}, cfg.MaxConcurrency)
	var wg sync.WaitGroup
	toolRuns := newAgentToolRuns()

	pollLoop := func(pollerCtx, sessionCtx context.Context) {
		policy := newPollPolicy()
		// nudged is set while a hint-armed short claim is pending, so a burst
		// of hints cannot keep pushing that claim back.
		nudged := false
		hadJobCh := make(chan bool, 64)
		timer := time.NewTimer(policy.backoff)
		defer timer.Stop()
		resetTimer := func(d time.Duration) {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(d)
		}

		// releaseSlots gives back concurrency slots that were reserved for a
		// claim but never filled (the queue ran dry mid-claim).
		releaseSlots := func(n int) {
			for i := 0; i < n; i++ {
				<-semaphore
			}
		}

		// reserveSlots takes up to n free concurrency slots and reports how many
		// it actually got. Only the poller ever acquires, so this normally
		// returns n; the default branch keeps it from ever blocking.
		reserveSlots := func(n int) int {
			reserved := 0
			for reserved < n {
				select {
				case semaphore <- struct{}{}:
					reserved++
				default:
					return reserved
				}
			}
			return reserved
		}

		// dispatchBatch fills every free concurrency slot from ONE batched
		// claim: one round-trip and one claim transaction per cycle instead of
		// one per slot. Returns how many jobs it started.
		//
		// Slots are reserved BEFORE the claim so every job that comes back can
		// start immediately. A claimed job with no slot to run in would sit
		// IN_PROGRESS on Core with nothing executing it, so the reservation is
		// what makes the batch safe.
		dispatchBatch := func() int {
			free := cap(semaphore) - len(semaphore)
			if free <= 0 {
				return 0
			}

			reserved := reserveSlots(free)
			if reserved == 0 {
				return 0
			}

			jobs, err := grpcClient.NextJobs(sessionCtx, reserved)
			if err != nil {
				NewTuiLogger(events, "Jobs").ErrorE("Failed to pull jobs", err)
				releaseSlots(reserved)
				return 0
			}

			started := 0
			for _, job := range jobs {
				if started >= reserved {
					// Core must never return more than the caller asked for.
					// If it ever does, the surplus cannot be run without a
					// slot, so stop instead of blocking the poller.
					break
				}
				started++
				wg.Add(1)
				go func(sc context.Context, j *pb.Job) {
					defer wg.Done()
					// The slot and the job's place in the running list (reported
					// to core on rejoin) are given back together.
					releaseSem := func() {
						grpcClient.ReleaseJob(j.GetId())
						<-semaphore
					}
					hadJob, usedAsync := processJob(sc, j, grpcClient, getBrowser, events, mgr, proxy, releaseSem)
					if !usedAsync {
						releaseSem() // Legacy: release at return
					}
					// Connector path: semaphore released by completion handler asynchronously.
					select {
					case hadJobCh <- hadJob:
					default:
					}
				}(sessionCtx, job)
			}

			// Slots reserved for jobs that never arrived go straight back.
			releaseSlots(reserved - started)
			return started
		}

		// drainFeedback applies every completed poll's result so a burst of
		// completions is reflected before the next dispatch cycle.
		drainFeedback := func() {
			for {
				select {
				case hadJob := <-hadJobCh:
					policy.feedback(hadJob)
				default:
					return
				}
			}
		}

		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-ctx.Done():
				return
			case hadJob := <-hadJobCh:
				wasFlowing := policy.flowing()
				policy.feedback(hadJob)
				// A job found while idle must trigger a quick refill instead of
				// waiting out the long backoff already armed on the timer.
				if !wasFlowing && policy.flowing() {
					resetTimer(pollRefillDelay)
				}
			case <-grpcClient.JobsAvailable():
				// While flowing the poller already refills quickly; idle, claim
				// now instead of waiting out the long backoff.
				if !nudged && !policy.flowing() {
					nudged = true
					resetTimer(pollRefillDelay)
				}
			case <-timer.C:
				nudged = false
				drainFeedback()
				if sessionCtx == nil || sessionCtx.Err() != nil {
					resetTimer(pollMaxBackoff)
					continue
				}
				if len(semaphore) == cap(semaphore) {
					resetTimer(pollBusyDelay) // every slot is busy
					continue
				}
				// One batched claim fills EVERY free slot. The old cadence
				// dispatched one job per backoff tick, which left most of the
				// configured concurrency idle while jobs sat pending in the
				// registry — and cost one round-trip plus one claim
				// transaction per slot to do it.
				resetTimer(policy.nextDelay(dispatchBatch()))
			}
		}
	}

	// The connection→poller lifecycle lives in runReadyConsumer so its state
	// machine is unit-testable: a duplicate or coalesced ready notification must
	// never leave the worker connected without a job poller.
	go runReadyConsumer(ctx, ready, readyDeps{
		setup: func(parent context.Context) (context.Context, context.CancelFunc) {
			sessionCtx, sessionCancel := context.WithCancel(parent)

			if cfg.Network != "" {
				if err := connectInternalNetwork(sessionCtx, grpcClient, cfg.Network, events); err != nil {
					log.ErrorE("Failed to connect internal network", err)
					sessionCancel()
					return nil, nil
				}
				log.Success("Connected to internal network: %s", cfg.Network)
			}

			runTool := func(sessionID string, run *workers.ToolRun, send toolResultSender) {
				runCtx, done, ok := toolRuns.start(sessionCtx, sessionID)
				if !ok {
					_ = send(workers.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR, []byte("worker is shutting down"), 0)
					return
				}
				// mgr/proxy are read at call time: they are set after the
				// connector server starts, which may be after this setup runs.
				go func() {
					defer done()
					runAgentTool(runCtx, sessionID, grpcClient.OwnerID(), run, events, mgr, proxy, send)
				}()
			}
			go startRemoteExecuteHandler(sessionCtx, grpcClient, workspaceRoot, toolPath, cmdSandbox, agentEgress, agentBrowser, events, runTool, toolRuns.cancel)
			return sessionCtx, sessionCancel
		},
		startPoller: func(sessionCtx context.Context) context.CancelFunc {
			pollerCtx, pollerCancel := context.WithCancel(sessionCtx)
			go pollLoop(pollerCtx, sessionCtx)
			log.Success("Job poller started (concurrency: %d)", cfg.MaxConcurrency)
			return pollerCancel
		},
		onConnected: func() {
			log.Success("Worker connected/reconnected")
			Emit(events, TuiEvent{
				Type:     EventConnected,
				WorkerID: grpcClient.WorkerID(),
				Host:     cfg.GrpcHost,
				Port:     cfg.GrpcPort,
			})
		},
		onDisconnected: func() {
			log.Warning("Disconnected from core, suspending...")
			Emit(events, TuiEvent{
				Type:             EventDisconnected,
				DisconnectReason: "Connection lost",
			})
		},
	})

	// Connector machinery (gRPC server + Docker runtime) only for node mode.
	// CLI workers may not have Docker installed — they run built-in tools only.
	if cfg.Mode == "node" {
		// Start connector gRPC server for Docker connectors.
		// Non-fatal: worker can still operate legacy path without connector server.
		proxy = connector.NewProxy()
		proxy.SetLogger(log)
		// Port containers dial back on: the configured one, or the OS-assigned
		// one when WORKER_CONNECTOR_PORT=0 (several workers on one host).
		connectorPort := cfg.ConnectorPort
		connectorServer, err := connector.NewServer(
			// Bind all interfaces ("host:port" with an empty host): connector
			// containers reach this listener via host.docker.internal / bridge
			// IPs derived by resolveConnectorAddr. Never bind localhost — it
			// would place the listener on the worker's loopback, unreachable
			// from spawned containers. Guarded by TestConnectorServerBindsAllInterfaces.
			fmt.Sprintf(":%d", cfg.ConnectorPort),
			proxy,
			cfg.ConnectorToken,
		)
		if err != nil {
			log.Error("connector server init failed (non-fatal): %v", err)
		} else {
			connectorPort = connectorServer.Port()
			connectorServer.SetLogger(log)
			// mTLS is env-gated (WORKER_CONNECTOR_TLS_CERT/KEY/CA, all three
			// required); without it the listener stays plaintext for backward
			// compatibility. Cert contents are never logged.
			if connectorServer.TLSEnabled() {
				log.Info("connector server: mutual TLS enabled (client certificates verified against WORKER_CONNECTOR_TLS_CA)")
			} else {
				log.Warning("connector server: running WITHOUT TLS (plaintext) — set WORKER_CONNECTOR_TLS_CERT, WORKER_CONNECTOR_TLS_KEY and WORKER_CONNECTOR_TLS_CA to require client certificates")
			}
			go func() {
				log.Success("connector server listening on %s", connectorServer.Addr())
				if err := connectorServer.Serve(workerCtx); err != nil {
					log.Warning("connector server stopped: %v", err)
				}
			}()
		}

		// Construct Docker runtime + execution manager for connector (image-based) jobs.
		// ponytail: when legacy command path retires, limit moves into Manager and semaphore dies.
		// Manager maxConcurrency=0 (unlimited) — the worker semaphore at :145 is the SOLE
		// concurrency gate for both legacy and connector paths.
		var mgrInit *execution.Manager
		if proxy != nil {
			// ConnectorAddr is an explicit override for the address containers use to reach
			// this worker. Precedence: cfg.ConnectorAddr (populated from the
			// WORKER_CONNECTOR_ADDR env by viper) > process env fallback > auto-derived
			// (container self IPv4 / host.docker.internal / bridge IPv4 gateway).
			// Empty = auto-derive; an IPv6 dial requires an explicit bracketed override.
			dockerRT, err := runtime.NewDockerRuntime("", cfg.ConnectorAddr, connectorPort, cfg.ConnectorToken, cfg.ConnectorNetwork)
			if err != nil {
				log.Error("container engine unavailable — image/connector jobs disabled: %v", err)
			} else {
				mgrInit = execution.NewManager(dockerRT, 0)
				mgrInit.SetLogger(log)
				dockerRT.SetLogger(log)
				dockerRT.ConfigureDNSResolvers(dnsresolver.Explicit(cfg.DNSResolvers))
				// Per-execution single-use connector auth: the Manager mints a
				// token per execution (before container creation) and the
				// connector server validates Register against it.
				if connectorServer != nil {
					connectorServer.SetTokenLookup(mgrInit)
				} else {
					log.Warning("connector server unavailable — pooled container registration/auth skipped")
				}
				// Worker-local egress proxy: connector containers route outbound
				// traffic through this listener instead of direct bridge egress.
				// Non-fatal like the connector server: a failed listener leaves
				// containers on direct egress (WORKER_EGRESS_PROXY=off does the
				// same deliberately). Binds all interfaces — containers reach it
				// via the resolved dial host — and is never published to the host.
				if config.EgressEnabled(*cfg) {
					// A bad allowlist fails closed: private targets stay blocked.
					allow, err := egress.ParseAllow(cfg.EgressAllow)
					if err != nil {
						log.Error("WORKER_EGRESS_ALLOW ignored, private targets stay blocked: %v", err)
					}
					runs := egress.NewRunCredentials()
					removeStaleTempFiles(os.TempDir(), time.Now())
					interceptor, sysBundle := loadInterceptionCA(cfg, log)
					recorder := newEgressRecorder(grpcClient, log)
					egressOpts := egress.Options{DenyHosts: []string{egressHostOf(dockerRT.ConnectorAddr()), cfg.GrpcHost}, Allow: allow, Logger: log, Runs: runs, Recorder: recorder}
					// Every execution's route comes from the Manager: with
					// Routes set, a label without one is denied, and a routed
					// one never dials direct.
					egressOpts.Routes = egressRoutes(mgrInit.RouteFor)
					ifaces, err := interfaceAddrs()
					if err != nil {
						log.Warning("upstream proxy policy: cannot list interface addresses: %v", err)
					}
					selfKnown := err == nil
					resolveCtx, cancelResolve := context.WithTimeout(workerCtx, 10*time.Second)
					egressOpts.UpstreamPolicy = upstreamAddrPolicy(resolveCtx, cfg.UpstreamProxyAllow, egressOpts.DenyHosts, ifaces, net.DefaultResolver.LookupHost, log.Error)
					cancelResolve()
					if interceptor != nil { // a typed nil would read as "interception on"
						egressOpts.Interceptor = interceptor
					}
					egressServer, err := egress.NewServer(fmt.Sprintf(":%d", cfg.EgressPort), mgrInit.ProxyAuth, egressOpts)
					if err != nil {
						log.Error("egress proxy init failed (non-fatal) — containers keep direct egress: %v", err)
					} else {
						dockerRT.ConfigureEgress(runtime.WithEgressPort(dockerRT.ConnectorAddr(), egressServer.Port()), cfg.GrpcHost, true)
						// NewServer bound the listener with Routes and the
						// proxy address policy wired in.
						upstreamIn.EgressListening = true
						upstreamIn.SelfAddrsKnown = selfKnown
						agentEgress = &agentProxy{runs: runs, port: egressServer.Port(), grpcHost: cfg.GrpcHost, recorder: recorder, systemBundle: sysBundle}
						if interceptor != nil {
							agentEgress.ca = interceptor
						}
						go recorder.Run(workerCtx)
						go func() {
							log.Success("egress proxy listening on %s", egressServer.Addr())
							if err := egressServer.Serve(workerCtx); err != nil {
								log.Warning("egress proxy stopped: %v", err)
							}
						}()
					}
				} else {
					dockerRT.ConfigureEgress("", "", false)
					log.Info("egress proxy disabled (WORKER_EGRESS_PROXY=off) — containers keep direct egress")
				}
				if cfg.ConnectorNetwork != "" {
					inspectCtx, cancelInspect := context.WithTimeout(workerCtx, 10*time.Second)
					internal, err := dockerRT.ConnectorNetworkInternal(inspectCtx)
					cancelInspect()
					if err != nil {
						log.Warning("connector network %s: %v", cfg.ConnectorNetwork, err)
					}
					upstreamIn.NetworkInternal = internal
				}
				upstreamRT = dockerRT
				// Phase 2 warm pool: idle containers of the same image survive
				// their execution and are reused for the next job (finished =
				// idle, next acquire hits). WORKER_POOL_ENABLED=false keeps
				// the legacy 1:1 model (every execution gets its own
				// container, removed on Done).
				poolMode := "1 container = 1 execution"
				if cfg.PoolEnabled {
					pool := execution.NewPoolManager(
						time.Duration(cfg.ConnectorIdleTimeout)*time.Second,
						cfg.MaxReplicasPerImage,
						cfg.MaxJobsPerContainer,
					)
					// Admission is resource-based, not a fixed container count:
					// reserve a headroom-adjusted share of the node's CPU/RAM
					// and let each container's declared limit decide whether
					// another one still fits.
					cpus, memoryBytes := sysresources.Detect()
					pool.SetResourceBudget(
						int(float64(cpus)*1000*connectorResourceHeadroom),
						int(float64(memoryBytes)*connectorResourceHeadroom),
					)
					mgrInit.SetPool(pool)
					// Proxy routing: BindExec/ReleaseExec map executions to
					// pooled containers; RemoveContainer drops swept/dead ones.
					mgrInit.SetStreamBinder(proxy)
					mgrInit.SetEvictor(proxy)
					// Server handoff: Done → ReleaseToIdle (keep container +
					// stream alive), unexpected stream death → ContainerDown
					// (stop, remove, evict).
					if connectorServer != nil {
						connectorServer.SetPoolNotifier(mgrInit)
					}
					go mgrInit.SweepLoop(workerCtx)
					poolMode = fmt.Sprintf("warm pool: idle_timeout=%ds max_replicas_per_image=%d", cfg.ConnectorIdleTimeout, cfg.MaxReplicasPerImage)
				}
				// Startup orphan reconcile (3-tier): deliberately OUTSIDE the
				// pool branch — 1:1 mode leaks exited containers too. Runs
				// pre-join (Connect starts only after this block), so OwnerID
				// still reflects the boot identity and this process owns no
				// containers yet. Bounded to 30s so a hung engine cannot stall
				// startup; failures are logged by the runtime, never fatal.
				reconcileStartupOrphans(workerCtx, dockerRT, grpcClient.OwnerID(), 30*time.Second)
				log.Success("execution manager ready (Docker runtime, unlimited concurrency, %s)", poolMode)

				if cfg.AgentSandbox {
					agentSandbox, agentSandboxErr = initAgentSandbox(workerCtx, dockerRT, cfg, toolPath, grpcClient, log)
				}
				// Every join (re)starts the background pull of the images core
				// lists, so the first job after an install or upgrade does not
				// wait on it. Never blocks the join loop or job handling.
				prePull = newPrePuller(workerCtx, dockerRT, log)
				grpcClient.SetJoinedHandler(func(images []string) {
					prePull.Pull(prePullImages(images, agentBrowser.image))
				})
			}
		}
		mgr = mgrInit
	}

	if cfg.AgentSandbox {
		if agentSandbox == nil && agentSandboxErr == nil {
			agentSandboxErr = fmt.Errorf("docker runtime unavailable (WORKER_MODE=%q)", cfg.Mode)
		}
		if agentSandboxErr != nil {
			log.Error("agent sandbox unavailable — agent shell commands will FAIL (no host fallback): %v", agentSandboxErr)
		}
	}
	cmdSandbox = selectCommandSandbox(cfg.AgentSandbox, agentSandbox, agentSandboxErr)
	// Advertise only a sandbox that actually works: core lets a shared global
	// worker serve every workspace's agents on the strength of this header.
	grpcClient.SetAgentSandbox(agentSandbox != nil)
	// Upstream proxy capability: decided once, before Connect starts the
	// poller and Join advertises it; never changed afterwards.
	upstreamIn.HasEncryptionKey = grpcClient.EncryptionPublicKey() != nil
	capable, reason := upstreamCapable(upstreamIn)
	if capable && (upstreamRT == nil || !upstreamRT.CanRouteUpstream()) {
		capable, reason = false, "container runtime cannot hold connectors to the egress proxy"
	}
	canRouteUpstream = capable
	grpcClient.SetUpstreamProxy(capable)
	// Before Connect: no browser command arrives earlier.
	if use, reason := obscuraUsable(browserBackendName, mgr != nil, upstreamRT != nil && upstreamRT.CanRouteUpstream()); use {
		agentBrowser.obscura = newObscuraBackend(mgr, grpcClient.OwnerID)
		agentBrowser.imagePresent = upstreamRT.ImagePresent
		if agentEgress != nil {
			agentBrowser.egressLease = newEgressLeaser(mgr.LeaseEgress, agentEgress.port)
			proxiedOnly = true
		}
		if prePull != nil {
			agentBrowser.pullImage = func(ref string) { prePull.Pull([]string{ref}) }
		}
		log.Info("agent browser sessions run in Obscura containers (WORKER_BROWSER_BACKEND=obscura)")
	} else if reason != "" {
		log.Warning("WORKER_BROWSER_BACKEND=obscura %s, so agent browser sessions use chromium", reason)
	}
	if capable {
		log.Success("upstream proxies supported on this worker")
	} else {
		log.Info("upstream proxies unsupported on this worker: %s", reason)
	}

	var telemetryManager telemetry.Manager
	if mgr != nil {
		telemetryManager = mgr
	}
	var connectorState telemetry.ConnectorState
	if proxy != nil {
		connectorState = proxy
	}
	telemetryProvider, err = telemetry.NewProvider(
		telemetryManager,
		connectorState,
		// In-flight jobs = concurrency-gate usage. A semaphore slot is taken the
		// moment a job is pulled and released only when it is finalized, so this
		// matches the registry's IN_PROGRESS jobs shown by the job graph / list.
		// The activeJobs map under-counts jobs queued behind the per-image pool,
		// which made the worker telemetry box disagree with the job graph.
		func() int { return len(semaphore) },
		cfg.MaxConcurrency,
		cfg.Mode,
		buildinfo.Current(),
	)
	if err != nil {
		log.Warning("worker telemetry disabled: failed to initialize provider: %v", err)
		telemetryProvider = nil
	} else {
		if cfg.Mode == "node" && mgr == nil {
			telemetryProvider.SetState(workers.WorkerRuntimeState_WORKER_RUNTIME_STATE_DEGRADED)
		}
		grpcClient.SetTelemetryProvider(telemetryProvider)
	}

	// Job cancellation pushed by core-api over the bidirectional worker stream.
	// Mirrors the internal teardown paths (health failure / connect timeout):
	// the execution is cancelled (stops + removes the container) and the drain
	// is unwound, which is what releases the concurrency slot and finalizes the
	// job. The concurrency slot is deliberately NOT released here — the drain owns
	// it, so releasing twice would corrupt the semaphore.
	grpcClient.SetStreamCancelHandler(func(jobID, reason string) {
		execID, running := findExecutionByJob(jobID)
		if !running {
			// Already finished, or it is a legacy in-process job with no
			// container to stop. Either way there is nothing to do.
			log.Info("cancel for job %s: no running container execution (reason=%s)", jobID, reason)
			return
		}
		log.Info("cancelling job %s on core request (reason=%s) exec=%s", jobID, reason, execID)
		// Docker's stop waits out a 10s grace period, and this handler runs on the
		// stream's receive loop — doing it inline would stall heartbeats and
		// serialize every subsequent cancel. Tear down off the loop.
		go func() {
			if mgr != nil {
				cleanupCtx, cancelCleanup := newDetachedCleanupContext()
				if err := mgr.Cancel(cleanupCtx, execID); err != nil {
					log.ErrorE(fmt.Sprintf("[%s] Failed to cancel execution %s", jobID, execID), err)
				}
				cancelCleanup()
			}
			if proxy != nil {
				// Report the real reason instead of the generic "disconnected
				// before Done" the drain would otherwise finalise the job with.
				proxy.SetError(execID, fmt.Sprintf("cancelled: %s", reason))
				proxy.OnConnectorDown(execID)
			}
		}()
	})

	// Connect AFTER node-mode setup: the startup orphan reconcile above must
	// finish before this process can receive jobs (and thus create
	// containers), so a fresh container can never be misclassified as a
	// leftover of a previous run.
	go grpcClient.Connect(workerCtx, ready)

	ticker := time.NewTicker(time.Second)
	go func() {
		defer ticker.Stop()
		var lastLogged int
		for {
			select {
			case <-ticker.C:
				running := len(semaphore)

				if running != lastLogged {
					lastLogged = running
				}

				Emit(events, TuiEvent{
					Type:           EventMetrics,
					ActiveJobs:     running,
					MaxConcurrency: cfg.MaxConcurrency,
				})
			case <-ctx.Done():
				return
			}
		}
	}()

	<-ctx.Done()
	log.Info("Signal received, stopping...")
	// runReadyConsumer stops the poller and cancels the session when this ctx is
	// done, so no explicit cancel is needed here; in-flight jobs drain below.
	log.Info("Poller stopped, waiting for jobs...")

	wg.Wait()
	toolRuns.stopAndWait()
	if agentSandbox != nil {
		// The stream-end cleanup normally removes them; this covers a
		// shutdown racing that cleanup.
		cleanupCtx, cancelCleanup := newDetachedCleanupContext()
		agentSandbox.CloseAll(cleanupCtx)
		cancelCleanup()
	}
	log.Info("All jobs finished")

	agentBrowser.shutdown()
	if lazyBrowser != nil {
		if err := lazyBrowser.Close(); err != nil {
			log.Warning("Browser close: %v", err)
		}
	}
	if lazyLauncher != nil {
		lazyLauncher.Kill()
		lazyLauncher.Cleanup()
	}
	// Shutdown drain: workerCancel() below only stops the pool SweepLoop —
	// without an explicit drain every idle pooled container would outlive the
	// worker (up-forever orphans). All jobs are done (wg.Wait above), so drain
	// stops+removes the idle containers first; busy containers carrying live
	// executions are untouched.
	if mgr != nil {
		mgr.DrainPool()
	}
	if telemetryProvider != nil {
		telemetryProvider.SetState(workers.WorkerRuntimeState_WORKER_RUNTIME_STATE_DRAINING)
		reportCtx, cancelReport := context.WithTimeout(context.Background(), 2*time.Second)
		if _, reportErr := grpcClient.ReportTelemetry(reportCtx); reportErr != nil {
			log.Warning("final worker telemetry report failed: %v", reportErr)
		}
		cancelReport()
	}
	log.Success("Shutdown complete")

	workerCancel()
}

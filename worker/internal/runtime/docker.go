package runtime

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/docker/docker/api/types"
	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/filters"
	"github.com/docker/docker/api/types/image"
	"github.com/docker/docker/api/types/network"
	"github.com/docker/docker/api/types/system"
	"github.com/docker/docker/client"
	"github.com/docker/docker/errdefs"

	"oasm-worker/internal/security"
)

// ConnectionLost reports whether err comes from a request the engine did not
// answer, or cut off while answering, rather than from one it refused.
func ConnectionLost(err error) bool {
	return client.IsErrConnectionFailed(err) || errors.Is(err, io.ErrUnexpectedEOF)
}

// DockerRuntime implements ExecutionRuntime via Docker Engine API over docker.sock.
// ponytail: no CLI, no docker binary exec, only Engine API via github.com/docker/docker/client.
type DockerRuntime struct {
	cli            *client.Client
	host           string // e.g. unix:///var/run/docker.sock (from WORKER_DOCKER_HOST)
	connectorAddr  string // resolved dial address containers use to reach the worker's connector gRPC server
	connectorToken string // shared secret for connector authentication
	// connectorNetwork, when set, replaces the default bridge for connector
	// containers (WORKER_CONNECTOR_NETWORK); empty keeps the bridge.
	connectorNetwork string
	// egressAddr is the resolved dial address containers use to reach the
	// worker-local egress proxy (host:port), derived from connectorAddr by
	// swapping in the egress port. Empty = egress disabled.
	egressAddr string
	// egressEnabled gates proxy env injection (WORKER_EGRESS_PROXY).
	egressEnabled bool
	// dnsResolvers is the OASM_DNS_RESOLVERS value ("host:port,..."), empty = unset.
	dnsResolvers string
	// connectorNetworkInternal is the engine's Internal flag of
	// connectorNetwork, recorded at startup by ConnectorNetworkInternal.
	connectorNetworkInternal bool
	// egressGrpcHost is core-api's address for NO_PROXY (containers must
	// reach it directly for callbacks, never via the proxy).
	egressGrpcHost string
	// cpuQuotaUnsupported is set when the daemon lacks CPU CFS quota support;
	// such daemons reject any NanoCPUs value at container create (#734).
	cpuQuotaUnsupported atomic.Bool
	// bootID marks this process's containers, which ReconcileOrphans keeps.
	bootID string
	logger Logger
	// pullProgress, when set, receives image pull progress: jobID, image,
	// fraction downloaded (negative = indeterminate) and a terminal flag.
	pullProgress func(jobID, image string, pulled float64, done bool)
}

// Logger receives DockerRuntime lifecycle log lines (image pull, create, start,
// stop, remove). TuiLogger (worker package) satisfies it structurally.
// A nil logger disables logging (safe).
type Logger interface {
	Info(msg string, args ...any)
	Warning(msg string, args ...any)
}

// ProgressLogger is the optional Logger extension for pull progress. A logger
// that does not implement it (tests, plain loggers) simply gets no progress
// reporting — pull still works, only the bar is missing.
type ProgressLogger interface {
	ImagePullProgress(jobID, image string, pulled float64, done bool)
}

// SetLogger wires a lifecycle logger. Nil disables logging (safe). A logger
// implementing ProgressLogger additionally receives image pull progress.
func (d *DockerRuntime) SetLogger(l Logger) {
	d.logger = l
	if pl, ok := l.(ProgressLogger); ok {
		d.pullProgress = pl.ImagePullProgress
	} else {
		d.pullProgress = nil
	}
}

func (d *DockerRuntime) logInfo(msg string, args ...any) {
	if d.logger != nil {
		d.logger.Info(msg, args...)
	}
}

func (d *DockerRuntime) logWarning(msg string, args ...any) {
	if d.logger != nil {
		d.logger.Warning(msg, args...)
	}
}

// Image pull progress cadence. The Docker pull stream emits a frame per layer
// per read, which is far more than a progress bar or a log needs; two updates
// per second with a 1%-step floor keeps the display responsive without
// flooding the TUI event channel.
const (
	pullProgressInterval = 500 * time.Millisecond
	pullProgressStep     = 0.01
)

// pullFrame is one JSON object from the Docker pull stream. Progress fields
// are per-layer byte counts; `error` marks a failed pull.
type pullFrame struct {
	Status         string `json:"status"`
	ID             string `json:"id"`
	Error          string `json:"error"`
	ProgressDetail struct {
		Current int64 `json:"current"`
		Total   int64 `json:"total"`
	} `json:"progressDetail"`
}

// pullAccumulator turns a stream of per-layer progress frames into one
// monotonic fraction for the whole pull.
//
// Layering maths: every frame carries only its own layer's bytes, but layers
// are downloaded in parallel, so naive summing double-counts and per-frame
// percentages jump backwards. Instead each layer's HIGH-WATER mark is kept in
// the map and the fraction is `sum(current) / sum(total)`. Total bytes only
// grow as new layers appear, which makes the fraction monotonic in practice.
type pullAccumulator struct {
	layers  map[string][2]int64 // layer id -> {current high-water, total}
	started bool
}

func newPullAccumulator() *pullAccumulator {
	return &pullAccumulator{layers: map[string][2]int64{}}
}

// add records one frame. Fetching is gated until the first byte-progress
// frame: an image whose layers are all cached reports "Download complete"
// (with no progressDetail) for every layer, which must not be mistaken for a
// real download.
func (a *pullAccumulator) add(f pullFrame) {
	if f.ProgressDetail.Total <= 0 {
		return
	}
	cur, total := f.ProgressDetail.Current, f.ProgressDetail.Total
	prev := a.layers[f.ID]
	if cur > prev[0] {
		prev[0] = cur
	}
	if total > prev[1] {
		prev[1] = total
	}
	a.layers[f.ID] = prev
	a.started = true
}

// fraction reports bytes downloaded over bytes known.
func (a *pullAccumulator) fraction() (float64, bool) {
	if !a.started {
		return 0, false
	}
	var current, total int64
	for _, l := range a.layers {
		current += l[0]
		total += l[1]
	}
	if total <= 0 {
		return 0, false
	}
	got := float64(current) / float64(total)
	if got > 1 {
		got = 1
	}
	return got, true
}

// consumePull drains the pull stream, reporting progress through the wired
// logger. It returns the first frame-level error, if any; the caller decides
// how that interacts with the subsequent image inspect.
//
// Reporting is throttled: a tick is emitted when the fraction moves by at
// least pullProgressStep, when pullProgressInterval has passed, and always on
// completion. A frame-level error is reported as a terminal tick followed by a
// warning line — the pull may still have succeeded for other layers.
func (d *DockerRuntime) consumePull(ctx context.Context, r io.Reader, spec JobSpec) error {
	acc := newPullAccumulator()
	var firstErr error
	var emitted float64
	lastSent := time.Now()

	report := func(done bool) {
		// A pull for no job (the background pre-pull) has no progress row.
		if d.pullProgress == nil || !acc.started || spec.JobID == "" {
			return
		}
		got, ok := acc.fraction()
		if !ok && !done {
			return
		}
		d.pullProgress(spec.JobID, spec.Image, got, done)
	}

	dec := json.NewDecoder(r)
	for {
		if ctx.Err() != nil {
			break
		}
		var frame pullFrame
		if err := dec.Decode(&frame); err != nil {
			if err != io.EOF && firstErr == nil {
				firstErr = fmt.Errorf("read pull progress: %w", err)
			}
			break
		}
		if frame.Error != "" && firstErr == nil {
			firstErr = fmt.Errorf("%s", frame.Error)
		}
		acc.add(frame)

		got, ok := acc.fraction()
		if ok && (got-emitted >= pullProgressStep || time.Since(lastSent) >= pullProgressInterval) {
			report(false)
			emitted = got
			lastSent = time.Now()
		}
	}
	report(true)

	if firstErr != nil {
		d.logWarning("docker: image pull reported an error: %s: %v", spec.Image, firstErr)
	}
	return firstErr
}

// pullStallTimeout is how long an image pull may go without a sign of progress.
// Extracting one large layer can take minutes. A var so tests can shrink it.
var pullStallTimeout = 10 * time.Minute

var errPullStalled = errors.New("the pull made no progress for too long")

// stallReader restarts the timer with every read that returns data.
type stallReader struct {
	io.Reader
	timer *time.Timer
}

func (r stallReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		r.timer.Reset(pullStallTimeout)
	}
	return n, err
}

// ensureImage pulls spec.Image unless the engine already holds it, and
// returns the image's inspect result. pulled reports whether a pull ran.
func (d *DockerRuntime) ensureImage(ctx context.Context, spec JobSpec) (inspect image.InspectResponse, pulled bool, err error) {
	inspect, inspectErr := d.cli.ImageInspect(ctx, spec.Image)
	if imageIsCached(inspectErr) {
		return inspect, false, nil
	}
	// Jobs of the image queue for as long as it is being pulled, so a pull that
	// hangs must end.
	pullCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	stall := time.AfterFunc(pullStallTimeout, func() { cancel(errPullStalled) })
	defer stall.Stop()
	pullReader, err := d.cli.ImagePull(pullCtx, spec.Image, image.PullOptions{})
	if err != nil {
		if context.Cause(pullCtx) == errPullStalled {
			err = errPullStalled
		}
		return inspect, false, fmt.Errorf("image pull %s: %w", spec.Image, err)
	}
	// Stream the pull instead of discarding it: the JSON progress frames
	// carry per-layer byte counts, which is the only way to tell a slow
	// download from a stalled one. Consuming the stream is also required —
	// the pull completes only while the reader is drained.
	d.logInfo("docker: pulling image: %s", spec.Image)
	pullErr := d.consumePull(ctx, stallReader{pullReader, stall}, spec)
	pullReader.Close()
	if context.Cause(pullCtx) == errPullStalled {
		pullErr = errPullStalled
	}
	inspect, inspectErr = d.cli.ImageInspect(ctx, spec.Image)
	// A frame error can come from one layer of a pull that still landed,
	// so it is fatal only when the image is really missing afterwards.
	if pullErr != nil && inspectErr != nil {
		return inspect, true, fmt.Errorf("image pull %s: %w", spec.Image, pullErr)
	}
	return inspect, true, nil
}

// IsNotFound reports whether err is the engine saying the object does not
// exist, so callers outside this package need not know Docker's error types.
func IsNotFound(err error) bool { return errdefs.IsNotFound(err) }

// ImagePresent reports whether the engine holds ref, without pulling it.
func (d *DockerRuntime) ImagePresent(ctx context.Context, ref string) (bool, error) {
	if d.cli == nil {
		return false, fmt.Errorf("docker client not initialized")
	}
	_, err := d.cli.ImageInspect(ctx, ref)
	switch {
	case err == nil:
		return true, nil
	case errdefs.IsNotFound(err):
		return false, nil
	}
	return false, err
}

// EnsureImage pulls ref unless the engine already holds it (the worker's
// background pre-pull of the preinstalled connector images). pulled reports
// whether a pull ran. No job owns it, so it reports no pull progress.
func (d *DockerRuntime) EnsureImage(ctx context.Context, ref string) (pulled bool, err error) {
	if d.cli == nil {
		return false, fmt.Errorf("docker client not initialized")
	}
	_, pulled, err = d.ensureImage(ctx, JobSpec{Image: ref})
	return pulled, err
}

// resolveHost resolves the Docker engine endpoint with precedence:
// explicit host arg > WORKER_DOCKER_HOST env > existing DOCKER_HOST env > platform default.
func resolveHost(host, dockerHostEnv, workerDockerHostEnv, goos string) string {
	if host != "" {
		return host
	}
	if workerDockerHostEnv != "" {
		return workerDockerHostEnv
	}
	if dockerHostEnv != "" {
		return dockerHostEnv
	}
	if goos == "windows" {
		return "npipe:////./pipe/docker_engine"
	}
	return "unix:///var/run/docker.sock"
}

// envTruthy reports whether an env var carries an opt-in value
// (1/true/yes/on, case-insensitive). Used for explicit opt-ins like
// WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT.
func envTruthy(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

// NewDockerRuntime creates a DockerRuntime dialing via docker.sock.
// host defaults to npipe on Windows / unix socket elsewhere; WORKER_DOCKER_HOST
// and DOCKER_HOST env override an empty host (see resolveHost).
// A pre-set DOCKER_HOST is never clobbered: the resolved host is passed to the
// client explicitly instead of being written into the process environment.
// connectorAddr is the explicit dial address containers use to reach the
// worker's connector server (precedence: connectorAddr arg >
// WORKER_CONNECTOR_ADDR env). Networking is explicit: when both are empty the
// constructor FAILS FAST with guidance instead of guessing an address spawned
// containers may not be able to dial. The legacy auto-derive chain
// (resolveConnectorAddr) only runs under the explicit
// WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT=1 opt-in, which logs a warning so the
// fallback is never silent. connectorPort is the port the worker's connector
// gRPC server actually listens on; it completes a port-less connectorAddr (see
// withListenPort) and the auto-derived address. connectorNetwork, when set,
// attaches connector containers to that Docker network and — absent an
// explicit connectorAddr — has them dial this worker container's own IP on it
// (resolveSelfNetworkAddr): no published host port, so replicas of a scaled
// worker never collide.
func NewDockerRuntime(host string, connectorAddr string, connectorPort int, connectorToken string, connectorNetwork string) (*DockerRuntime, error) {
	host = resolveHost(host, os.Getenv("DOCKER_HOST"), os.Getenv("WORKER_DOCKER_HOST"), runtime.GOOS)
	cli, err := client.NewClientWithOpts(client.FromEnv, client.WithHost(host), client.WithAPIVersionNegotiation())
	if err != nil {
		return nil, err
	}
	// Config (cfg.ConnectorAddr, populated from WORKER_CONNECTOR_ADDR by viper)
	// wins over a direct env read, which is kept as a fallback for standalone
	// runtime users. Both carry the same value in the normal worker path.
	override := connectorAddr
	if override == "" {
		override = os.Getenv("WORKER_CONNECTOR_ADDR")
	}
	hostname, _ := os.Hostname()
	addr := withListenPort(override, connectorPort)
	if addr == "" && connectorNetwork != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		addr, err = resolveSelfNetworkAddr(ctx, cli, hostname, connectorNetwork, connectorPort)
		cancel()
		if err != nil {
			return nil, err
		}
	}
	if addr == "" && !envTruthy("WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT") {
		return nil, fmt.Errorf(
			"WORKER_CONNECTOR_ADDR is required: set it to a host or IP connector containers can dial back to — the worker's LAN IP (e.g. 192.168.1.50:%d), a DNS name containers resolve, or host.docker.internal:%d when the worker runs on the Docker host. The port may be omitted: the worker appends the one it listens on (required with WORKER_CONNECTOR_PORT=0). Do NOT use 0.0.0.0: the connector may bind there, but containers cannot dial it. A containerized worker can instead set WORKER_CONNECTOR_NETWORK to a Docker network it is attached to. To keep the legacy auto-detect chain (self-IP → host.docker.internal → bridge gateway → 172.17.0.1) set WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT=1",
			connectorPort, connectorPort)
	}
	if addr == "" {
		fmt.Fprintf(os.Stderr, "WARNING: WORKER_CONNECTOR_ADDR is empty; WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT=1 opted into the legacy auto-detect chain (self-IP → host.docker.internal → bridge gateway → 172.17.0.1). Prefer an explicit address connector containers can dial back to.\n")
		addr, err = resolveConnectorAddr(context.Background(), cli, hostname, "", connectorPort, runtime.GOOS)
		if err != nil {
			return nil, err
		}
	}
	return &DockerRuntime{
		cli:              cli,
		host:             host,
		connectorAddr:    addr,
		connectorToken:   connectorToken,
		connectorNetwork: connectorNetwork,
		bootID:           generateExecID(),
	}, nil
}

// resolveSelfNetworkAddr returns this worker container's IPv4 on network,
// joined with port: the address connector containers attached to the same
// network dial. Each replica has its own IP, so they all keep the default
// listen port without publishing it. Fails when the worker is not a container
// on that network (a host process, or a compose service missing the network).
func resolveSelfNetworkAddr(ctx context.Context, di dockerInspector, hostname, network string, port int) (string, error) {
	j, err := di.ContainerInspect(ctx, hostname)
	if err != nil {
		return "", fmt.Errorf("WORKER_CONNECTOR_NETWORK=%s: inspect own container %q: %w (the worker must run as a container attached to that network)", network, hostname, err)
	}
	if j.NetworkSettings != nil {
		if ep, ok := j.NetworkSettings.Networks[network]; ok && ep != nil {
			if ip := net.ParseIP(ep.IPAddress); ip != nil && ip.To4() != nil {
				return net.JoinHostPort(ep.IPAddress, strconv.Itoa(port)), nil
			}
		}
	}
	return "", fmt.Errorf("WORKER_CONNECTOR_NETWORK=%s: worker container %q has no IPv4 address on that network — attach the worker to it", network, hostname)
}

// Ping reports whether the engine answers.
func (d *DockerRuntime) Ping(ctx context.Context) error {
	if d.cli == nil {
		return fmt.Errorf("docker client not initialized")
	}
	_, err := d.cli.Ping(ctx)
	return err
}

// ProbeCPUQuota finds out whether the engine takes CPU limits. Call it whenever
// the engine becomes reachable, before the first Create.
func (d *DockerRuntime) ProbeCPUQuota(ctx context.Context) {
	if d.cli == nil {
		return
	}
	unsupported := detectCPUQuotaUnsupported(ctx, d.cli)
	d.cpuQuotaUnsupported.Store(unsupported)
	if unsupported {
		d.logWarning("Docker host does not support CPU CFS quota; tool containers will run without CPU limits")
	}
}

// systemInfoer is the Docker Engine API subset needed to probe host
// capabilities. Satisfied by *client.Client.
type systemInfoer interface {
	Info(ctx context.Context) (system.Info, error)
}

// detectCPUQuotaUnsupported reports whether the daemon cannot enforce CPU CFS
// quota. An Info error keeps CPU limits on (today's behaviour).
func detectCPUQuotaUnsupported(ctx context.Context, c systemInfoer) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	info, err := c.Info(ctx)
	if err != nil {
		return false
	}
	return !info.CPUCfsQuota
}

// dockerInspector is the Docker Engine API subset needed to auto-derive the
// connector address. Satisfied by *client.Client.
type dockerInspector interface {
	ContainerInspect(ctx context.Context, containerID string) (container.InspectResponse, error)
	NetworkInspect(ctx context.Context, networkID string, options network.InspectOptions) (network.Inspect, error)
	ServerVersion(ctx context.Context) (types.Version, error)
}

// resolveConnectorAddr derives the address connector containers use to dial the
// worker's connector gRPC server. Precedence:
//  1. override (cfg.ConnectorAddr / WORKER_CONNECTOR_ADDR) — used as-is when
//     non-empty; this is the only supported way to dial over IPv6 (bracketed,
//     e.g. [fdc4:...]:26276);
//  2. worker itself inside docker (hostname inspectable with an IPv4
//     bridge-network IP) — spawned containers (nil network = default bridge)
//     reach it directly;
//  3. host-terminal: host.docker.internal on every OS. Docker Desktop
//     (windows/darwin) resolves it via its built-in mapping; on linux the name
//     resolves only when the container carries the
//     host.docker.internal:host-gateway ExtraHosts entry — Create adds it
//     unconditionally, and it works on engines supporting host-gateway
//     (API >= 1.41 / Engine 20.10+, see supportsHostGateway);
//  4. linux on engines predating host-gateway support (API < 1.41 or
//     unreadable): the bridge network's IPv4 gateway, falling back to
//     172.17.0.1.
//
// IPv6 gateways in the bridge IPAM (e.g. the fdc4:... ULA Docker Engine 27+
// adds) are never auto-selected: default-bridge containers have no IPv6 route,
// so such a dial fails with "network is unreachable".
func resolveConnectorAddr(ctx context.Context, di dockerInspector, hostname, override string, port int, goos string) (string, error) {
	if override != "" {
		return override, nil
	}
	portStr := strconv.Itoa(port)

	if hostname != "" && di != nil {
		if j, err := di.ContainerInspect(ctx, hostname); err == nil && j.NetworkSettings != nil {
			if ep, ok := j.NetworkSettings.Networks["bridge"]; ok && ep != nil && ep.IPAddress != "" {
				if ip := net.ParseIP(ep.IPAddress); ip != nil && ip.To4() != nil {
					return net.JoinHostPort(ep.IPAddress, portStr), nil
				}
			}
		}
	}

	// Host-terminal worker: the stable host.docker.internal name works on every
	// OS. Desktop provides the mapping out of the box; on linux it is
	// guaranteed by the host-gateway ExtraHosts entry Create adds — when the
	// engine supports it. Older engines fall through to the bridge gateway.
	if goos == "windows" || goos == "darwin" {
		return net.JoinHostPort("host.docker.internal", portStr), nil
	}
	if di != nil {
		if v, err := di.ServerVersion(ctx); err == nil && supportsHostGateway(v.APIVersion) {
			return net.JoinHostPort("host.docker.internal", portStr), nil
		}
	}

	if di != nil {
		if nr, err := di.NetworkInspect(ctx, "bridge", network.InspectOptions{}); err == nil {
			for _, cfg := range nr.IPAM.Config {
				if cfg.Gateway == "" {
					continue
				}
				// Prefer an IPv4 gateway; skip IPv6-only entries (ULA or not).
				if ip := net.ParseIP(cfg.Gateway); ip != nil && ip.To4() != nil {
					return net.JoinHostPort(cfg.Gateway, portStr), nil
				}
			}
		}
	}

	return net.JoinHostPort("172.17.0.1", portStr), nil
}

// withListenPort completes a port-less dial address (e.g.
// WORKER_CONNECTOR_ADDR=host.docker.internal or a bare IPv6 literal) with the
// port the connector server listens on — the only way containers can reach a
// worker started on an OS-assigned port (WORKER_CONNECTOR_PORT=0). An address
// that already carries a port is returned verbatim: it may be a published or
// NAT-mapped port that differs from the listen port.
func withListenPort(addr string, port int) string {
	if addr == "" {
		return ""
	}
	if _, _, err := net.SplitHostPort(addr); err == nil {
		return addr
	}
	return net.JoinHostPort(strings.Trim(addr, "[]"), strconv.Itoa(port))
}

// supportsHostGateway reports whether the engine resolves the special
// host-gateway value in ExtraHosts (Docker Engine 20.10+, API >= 1.41 — Docker
// Desktop ships 20.10+ since 2020, so the desktop built-in mapping is the
// relevant mechanism there regardless). An unreadable version string is treated
// as unsupported so the caller falls back to the bridge gateway, which works on
// every engine.
func supportsHostGateway(apiVersion string) bool {
	major, minor, ok := strings.Cut(apiVersion, ".")
	if !ok {
		return false
	}
	maj, errM := strconv.Atoi(major)
	min, errM2 := strconv.Atoi(minor)
	if errM != nil || errM2 != nil {
		return false
	}
	return maj > 1 || (maj == 1 && min >= 41)
}

// NewDockerRuntimeWithClient creates a DockerRuntime with an existing client (for tests).
func NewDockerRuntimeWithClient(cli *client.Client, connectorAddr, connectorToken string) *DockerRuntime {
	return &DockerRuntime{
		cli:            cli,
		host:           "test",
		connectorAddr:  connectorAddr,
		connectorToken: connectorToken,
	}
}

// generateExecID produces a random hex string for execution tracking.
func generateExecID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// sanitizeToolName normalizes a tool name into Docker's container name charset
// ([a-z0-9_-]): lowercase, every non-alphanumeric rune collapses to a single
// '-', truncated to 80 chars so the final name stays well under Docker's
// 128-char limit.
//
// Runs of separators collapse too. A literal '-' is not special-cased as a
// passthrough because that produced tripled separators from display names:
// "Nikto - Web Server Scanner" → space '-', literal '-', space '-' → "nikto---
// web-server-scanner". Separators are also trimmed after truncation so a cut
// can never leave a dangling one.
func sanitizeToolName(tool string) string {
	t := strings.ToLower(tool)
	var b strings.Builder
	b.Grow(len(t))
	dash := false
	for _, r := range t {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '_':
			b.WriteRune(r)
			dash = false
		default:
			if !dash && b.Len() > 0 {
				b.WriteByte('-')
				dash = true
			}
		}
	}
	s := strings.Trim(b.String(), "-")
	if len(s) > maxToolSlugLen {
		s = s[:maxToolSlugLen]
	}
	s = strings.Trim(s, "-")
	if s == "" {
		s = "tool"
	}
	return s
}

// randHex4 returns 4 lowercase hex chars from crypto/rand (name collision suffix).
func randHex4() string {
	b := make([]byte, 2)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// maxToolSlugLen caps the tool segment; maxRegistrySlugLen caps the registry
// segment. Together they keep the whole name well under Docker's 128-char limit
// (5 "oasm-" + 80 + 1 + 32 + 1 + 4 random = 123).
const (
	maxToolSlugLen     = 80
	maxRegistrySlugLen = 32
)

// imageRegistrySlug extracts the registry host from an image reference and
// renders it into Docker's container-name charset: "ghcr.io" → "ghcr-io",
// "registry.local:5000/oasm/nmap:7.97" → "registry-local-5000".
//
// Only the REGISTRY is kept, never the repository path — the old scheme cut
// the whole image key at 8 chars, which leaked the repo ("ghcr-io-open-asm-…")
// and, when the cut landed on the separator, produced a doubled dash
// ("oasm-nuclei-ghcr-io--a3f1").
func imageRegistrySlug(image string) string {
	ref := image
	// Strip a digest: repo@sha256:… — the "@" tail carries no host.
	if i := strings.Index(ref, "@"); i >= 0 {
		ref = ref[:i]
	}
	// Strip a tag, but only when the colon comes after the last slash;
	// otherwise it is a registry port ("registry:5000/repo").
	if i := strings.LastIndex(ref, ":"); i >= 0 && i > strings.LastIndex(ref, "/") {
		ref = ref[:i]
	}
	host := ""
	if i := strings.Index(ref, "/"); i >= 0 {
		host = ref[:i]
	}
	// Per Docker's reference grammar the first segment is a registry only when
	// it looks like a host (has a dot or a port, or is "localhost"); otherwise
	// it is a Docker Hub namespace ("library/nuclei") and the registry is the
	// implicit default.
	if host == "" || (host != "localhost" && !strings.ContainsAny(host, ".:")) {
		return "docker-io"
	}
	slug := strings.Trim(sanitizeToolName(host), "-")
	if len(slug) > maxRegistrySlugLen {
		slug = strings.Trim(slug[:maxRegistrySlugLen], "-")
	}
	if slug == "" {
		return "docker-io"
	}
	return slug
}

// buildContainerName builds the container name oasm-<tool-slug>-<registry-slug>-<rand4>
// (e.g. "oasm-nikto-ghcr-io-1234"). The tool slug keeps a container listing
// readable, the registry slug groups containers by source, and the random
// suffix makes concurrent creates of the same tool collision-free; a 409
// Conflict (stale container holding the name) is retried once with a fresh
// suffix in Create.
//
// poolRef is the pool key when set, else the image — both carry the registry,
// so the name stays identical whether or not the warm pool is enabled.
func buildContainerName(tool, poolRef string) string {
	return fmt.Sprintf("oasm-%s-%s-%s", sanitizeToolName(tool), imageRegistrySlug(poolRef), randHex4())
}

// imageIsCached reports whether the engine already holds a local copy of the
// image: a nil error from ImageInspect means present. Any error (404 for a
// missing image, or a transient daemon error) means the caller falls back to a
// pull — the pull itself then surfaces genuine failures, so an inspect error
// never silently skips a needed fetch.
func imageIsCached(err error) bool {
	return err == nil
}

// volumeNameForImage returns a deterministic Docker volume name derived from
// the full image reference. Same image → same name (containers share one
// volume); different image → different name.
func volumeNameForImage(image string) string {
	s := sanitizeVolumeName(image)
	h := fnv.New32a()
	h.Write([]byte(image))
	return "oasm-" + s + "-" + fmt.Sprintf("%08x", h.Sum32())
}

// sanitizeVolumeName lowercases, replaces non-alphanumeric runs with single
// dashes, trims leading/trailing dashes, and truncates to keep the full
// Docker volume name ≤ 63 characters ("oasm-" + sanitized + "-" + 8hex).
func sanitizeVolumeName(s string) string {
	s = strings.ToLower(s)
	var b strings.Builder
	prevDash := false
	for _, c := range s {
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			b.WriteRune(c)
			prevDash = false
		} else if !prevDash {
			b.WriteRune('-')
			prevDash = true
		}
	}
	result := strings.Trim(b.String(), "-")
	// "oasm-" + sanitized + "-" + 8hex = 14 + len(sanitized) ≤ 63 → ≤49.
	if len(result) > 49 {
		result = result[:49]
		result = strings.TrimRight(result, "-")
	}
	return result
}

// ponytail: IfNotPresent only — no registry digest check. Rebuilds under the
// same tag need `docker rmi` / manual pull. Add WORKER_IMAGE_PULL_POLICY
// opt-in if auto-update ever needed.

// persistPathsFromLabels extracts container paths that should be backed by a
// per-image named volume. The oasm.persist label is a comma-separated list
// of absolute paths; relative or blank entries are ignored.
func persistPathsFromLabels(labels map[string]string) []string {
	raw, ok := labels["oasm.persist"]
	if !ok || strings.TrimSpace(raw) == "" {
		return nil
	}
	var paths []string
	for _, p := range strings.Split(raw, ",") {
		p = strings.TrimSpace(p)
		if p != "" && strings.HasPrefix(p, "/") {
			paths = append(paths, p)
		}
	}
	return paths
}

// hostResources maps worker RuntimeOpts to Docker HostConfig.Resources.
// Contract: opts.CPU is millicores (500m -> 500 -> 500000000 nanocpus) and
// opts.Memory is BYTES (resource.ParseMemoryToBytes already converted, e.g.
// 512Mi -> 536870912). Memory is passed through verbatim — it must NOT be
// re-multiplied: the Phase 1 unit bug (×1024*1024 on already-byte values)
// inflated 512Mi to ~512Gi. MemorySwap == Memory disables swap. Zero means
// "unlimited", which is what the runtime expects for legacy specs without
// resource defaults. NanoCPUs stays zero when the daemon lacks CPU CFS quota
// support, since it rejects any CPU limit there (#734).
func hostResources(opts RuntimeOpts, cpuQuotaUnsupported bool) container.Resources {
	r := container.Resources{
		Memory:     int64(opts.Memory),
		MemorySwap: int64(opts.Memory),
	}
	if !cpuQuotaUnsupported {
		r.NanoCPUs = int64(opts.CPU) * 1e6
	}
	return r
}

// applyDefaultIsolation wires security.DefaultIsolation into the container's
// HostConfig: read-only root filesystem, no-new-privileges, bridge network and
// a PID cap. It only ADDS hardening — opts set by the caller before this call
// (Resources CPU/memory, Tmpfs caches, per-image Binds, ExtraHosts)
// are untouched.
func applyDefaultIsolation(hc *container.HostConfig) {
	iso := security.DefaultIsolation()
	hc.ReadonlyRootfs = iso.ReadOnlyRootFS
	if iso.NetworkMode != "" {
		hc.NetworkMode = container.NetworkMode(iso.NetworkMode)
	}
	if iso.NoNewPrivileges {
		hc.SecurityOpt = append(hc.SecurityOpt, "no-new-privileges:true")
	}
	if iso.PidsLimit > 0 {
		limit := iso.PidsLimit
		hc.Resources.PidsLimit = &limit
	}
}

// ErrUpstreamUnroutable is Create's refusal of a routed spec it cannot hold
// to its route. It is the worker's setup, not the image, that is at fault.
var ErrUpstreamUnroutable = errors.New("upstream route requires the egress proxy and an internal connector network")

// ErrPublicOnlyUnroutable is Create's refusal of a public-only spec it cannot
// hold: like a route, PublicOnly is enforced only by the egress proxy.
var ErrPublicOnlyUnroutable = errors.New("public-only egress requires the egress proxy and an internal connector network")

// ErrProxyOnlyUnconfined is Create's refusal of a ProxyEnv container that
// could reach anything but the egress proxy.
var ErrProxyOnlyUnconfined = errors.New("a proxy-only container requires the egress proxy and an internal connector network")

// checkProxyOnlyEnv refuses extra env that would give a proxy-only
// container a second proxy or a bypass list.
func checkProxyOnlyEnv(spec JobSpec) error {
	if spec.ProxyEnv == "" {
		return nil
	}
	for _, kv := range spec.Env {
		k, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(k) {
		case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", strings.ToUpper(spec.ProxyEnv):
			return fmt.Errorf("proxy-only container: env %s is set by the runtime only", k)
		}
	}
	return nil
}

func (d *DockerRuntime) Create(ctx context.Context, spec JobSpec, opts RuntimeOpts) (Handle, error) {
	if spec.Image == "" {
		return Handle{}, fmt.Errorf("image required")
	}
	if spec.Tool == "" {
		return Handle{}, fmt.Errorf("tool required")
	}
	// The upstream route lives in the egress proxy, so it only holds for a
	// container that cannot go around it: proxied, on an internal network.
	// Checked before the engine is touched, so a refused job pulls nothing.
	if (len(spec.Upstream) > 0 || spec.UpstreamRouted) && (spec.DirectEgress || !d.CanRouteUpstream()) {
		return Handle{}, ErrUpstreamUnroutable
	}
	if spec.PublicOnly && (spec.DirectEgress || !d.CanRouteUpstream()) {
		return Handle{}, ErrPublicOnlyUnroutable
	}
	if spec.ProxyEnv != "" && (spec.DirectEgress || !d.CanRouteUpstream()) {
		return Handle{}, ErrProxyOnlyUnconfined
	}
	if err := checkProxyOnlyEnv(spec); err != nil {
		return Handle{}, err
	}
	if d.cli == nil {
		return Handle{}, fmt.Errorf("docker client not initialized")
	}

	// Build env vars for the container. Prefer the caller-supplied execID
	// (Manager's exec-N, single source of truth) so connector registration
	// matches the proxy's pending/stream key; fall back to a random hex id
	// for direct runtime users (legacy behavior).
	execID := spec.ExecID
	if execID == "" {
		execID = generateExecID()
	}
	direct := d.goesDirect(spec)
	env := buildContainerEnv(spec, d.connectorAddr, d.connectorToken, execID, EgressConfig{Addr: d.egressAddr, GrpcHost: d.egressGrpcHost, Enabled: !direct, DNSResolvers: d.dnsResolvers})

	// Container config: image, env, labels for lifecycle management.
	// oasm.pool_key (normalized image) names pooled containers and lets the
	// sweeper identify them; oasm-managed scopes the startup orphan
	// reconcile; oasm.last_used is informational only — the in-memory pool
	// owns sweep timing.
	labels := make(map[string]string, len(spec.Labels)+8)
	for k, v := range spec.Labels {
		labels[k] = v
	}
	createID := randHex4() + randHex4()
	for k, v := range map[string]string{
		"trace_id":     opts.TraceID,
		"tool":         spec.Tool,
		"exec_id":      execID,
		"oasm-managed": "true",
		createIDLabel:  createID,
		bootIDLabel:    d.bootID,
	} {
		labels[k] = v
	}
	poolRef := spec.PoolKey
	if poolRef == "" {
		poolRef = spec.Image
	}
	labels["oasm.pool_key"] = poolRef
	labels["oasm.last_used"] = time.Now().UTC().Format(time.RFC3339)
	// Ownership stamp (startup orphan reconcile): hash of the worker identity
	// so a restarted worker reclaims ITS running orphans and never a
	// sibling's. Absent for direct runtime users → tier 3 (keep) only.
	if spec.WorkerID != "" {
		labels["oasm.worker_id"] = spec.WorkerID
	}
	// Labels assigned after the struct literal so gofmt keeps
	// "Image: spec.Image" single-spaced (source-guard test).
	config := &container.Config{
		Image: spec.Image,
		Env:   env,
	}
	config.Labels = labels

	inspect, pulled, err := d.ensureImage(ctx, spec)
	if err != nil {
		return Handle{}, err
	}
	if pulled {
		d.logInfo("docker: image pull done: %s", spec.Image)
	} else {
		d.logInfo("docker: image pull skipped (cached): %s", spec.Image)
	}

	// Per-image persistence: read oasm.persist label (comma-separated
	// absolute container paths) from the image. Each path gets a named
	// volume derived from the image reference so same-image containers
	// share one volume while different images get separate ones.
	var persistBinds []string
	volName := volumeNameForImage(spec.Image)
	if inspect.Config != nil {
		if paths := persistPathsFromLabels(inspect.Config.Labels); len(paths) > 0 {
			persistBinds = make([]string, 0, len(paths))
			for _, p := range paths {
				persistBinds = append(persistBinds, volName+":"+p)
			}
		}
	}

	// Host config: resource limits + security hardening.
	// CPU: opts.CPU in millicores → NanoCPUs (1 millicore = 1e6 nanocpus).
	// Memory: opts.Memory in BYTES — passed through unchanged.
	// Tmpfs backs HOME/XDG_CACHE_HOME under /tmp: fast, container-local and
	// ephemeral, so no cross-job state leaks.
	hostConfig := &container.HostConfig{
		Resources:  hostResources(opts, d.cpuQuotaUnsupported.Load()),
		ExtraHosts: []string{"host.docker.internal:host-gateway"},
		Binds:      persistBinds,
		Tmpfs: map[string]string{
			"/tmp": "rw,nosuid,nodev,size=256m",
		},
	}
	applyDefaultIsolation(hostConfig)
	// Connector containers keep the daemon's "init" default: docker-init
	// reaps what a cancelled child leaves (a timed-out clone's git helpers)
	// in a warm-pool container. A browser session's PID 1 is the connector's
	// session adapter (it runs "obscura mcp" plus the egress relay), and it
	// must stay PID 1: only then does it sweep the processes that left
	// obscura's process group when the session ends. An init would take PID 1
	// and turn that sweep off.
	if spec.NoConnector {
		noInit := false
		hostConfig.Init = &noInit
	}
	if d.connectorNetwork != "" {
		hostConfig.NetworkMode = container.NetworkMode(d.connectorNetwork)
	}

	// Container name: oasm-<tool-slug>-<registry-slug>-<rand4>. An idle warm
	// container is reused by the next execution of the same image (Phase 2);
	// the name only has to be unique and readable, not the pool key itself.
	name := buildContainerName(spec.Tool, poolRef)

	resp, err := d.cli.ContainerCreate(ctx, config, hostConfig, nil, nil, name)
	if err != nil {
		if errdefs.IsConflict(err) {
			// Name held by a stale/foreign container: retry once with a fresh
			// random suffix.
			d.logInfo("docker: container name conflict, retrying with fresh suffix: %v", err)
			name = buildContainerName(spec.Tool, poolRef)
			resp, err = d.cli.ContainerCreate(ctx, config, hostConfig, nil, nil, name)
		}
		if createRefused(err) {
			return Handle{}, fmt.Errorf("container create: %w", err)
		}
		if err != nil {
			return d.removeFailedCreate(ctx, name, createID), fmt.Errorf("container create: %w", err)
		}
	}

	containerID := resp.ID
	d.logInfo("docker: container created: %s exec=%s job=%s tool=%s grpc=%s", containerID, execID, spec.JobID, spec.Tool, d.connectorAddr)

	// The connector network is internal (no route out), so a direct-egress
	// image also joins the default bridge for its outbound traffic; the
	// callback to the worker stays on the connector network.
	if direct && d.connectorNetwork != "" {
		if err := d.cli.NetworkConnect(ctx, directEgressNetwork, containerID, nil); err != nil {
			return d.removeUnstarted(ctx, containerID), fmt.Errorf("connect %s to %s: %w", containerID, directEgressNetwork, err)
		}
	}

	// Start the container. Clean up on failure so we don't leak containers.
	if err := d.cli.ContainerStart(ctx, containerID, container.StartOptions{}); err != nil {
		return d.removeUnstarted(ctx, containerID), fmt.Errorf("container start: %w", err)
	}
	d.logInfo("docker: container started: %s exec=%s job=%s", containerID, execID, spec.JobID)

	handle := Handle{
		ID:        containerID,
		Name:      name,
		CreatedAt: time.Now().UTC(),
		Labels: map[string]string{
			"trace_id":      opts.TraceID,
			"tool":          spec.Tool,
			"exec_id":       execID,
			"job_id":        spec.JobID,
			"oasm.pool_key": poolRef,
		},
	}
	if spec.WorkerID != "" {
		handle.Labels["oasm.worker_id"] = spec.WorkerID
	}
	return handle, nil
}

// bootIDLabel names the worker process that made a container.
const bootIDLabel = "oasm.boot_id"

// createIDLabel marks the container of one Create call, so the cleanup of a
// failed create cannot remove another container holding the same name.
const createIDLabel = "oasm.create_id"

const (
	failedCreateTimeout    = 10 * time.Second
	failedCreateChecks     = 3
	failedCreateRetryDelay = 500 * time.Millisecond
)

// removeUnstarted removes a container Create made but cannot hand out, and
// returns its handle when that failed.
func (d *DockerRuntime) removeUnstarted(ctx context.Context, id string) Handle {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), failedCreateTimeout)
	defer cancel()
	if err := d.Cleanup(ctx, Handle{ID: id}); err != nil {
		return Handle{ID: id}
	}
	return Handle{}
}

// createRefused reports an answer that says no container was made. After any
// other failure there may be one.
func createRefused(err error) bool {
	return errdefs.IsInvalidParameter(err) || errdefs.IsNotFound(err) || errdefs.IsConflict(err) ||
		errdefs.IsForbidden(err) || errdefs.IsUnauthorized(err)
}

// removeFailedCreate removes the container a failed ContainerCreate may have
// left: the daemon can finish a create whose request was cancelled or whose
// answer was lost, and possibly only after it, so a missing container is looked
// for again. It runs detached from the caller's ctx. The handle it returns
// names a container it could not check or remove.
func (d *DockerRuntime) removeFailedCreate(ctx context.Context, name, createID string) Handle {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), failedCreateTimeout)
	defer cancel()
	h := Handle{ID: name, Name: name, Labels: map[string]string{createIDLabel: createID}}
	var err error
	for attempt := 0; attempt < failedCreateChecks && ctx.Err() == nil; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
			case <-time.After(failedCreateRetryDelay):
			}
		}
		var found bool
		if found, err = d.removeCreated(ctx, h); found {
			break
		}
	}
	if err != nil {
		return h
	}
	return Handle{}
}

// removeCreated removes the container h names if it is the one of h's Create
// call. found is false while no container has the name or the check failed.
func (d *DockerRuntime) removeCreated(ctx context.Context, h Handle) (found bool, err error) {
	info, err := d.cli.ContainerInspect(ctx, h.ID)
	if errdefs.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if info.Config == nil || info.Config.Labels[createIDLabel] != h.Labels[createIDLabel] {
		return true, nil
	}
	return true, d.Cleanup(ctx, Handle{ID: info.ID})
}

// Start starts the container unless it is already running. Create already
// starts the container and Manager.Submit calls Start right after Create, so
// an unconditional second ContainerStart would be a redundant (racy) double
// start. Inspect-first keeps Start safe for both paths: no-op when running,
// real start when stopped.
func (d *DockerRuntime) Start(ctx context.Context, h Handle) error {
	if d.cli == nil {
		return fmt.Errorf("docker client not initialized")
	}
	if res, err := d.Inspect(ctx, h); err == nil && res.Running {
		return nil
	}
	return d.cli.ContainerStart(ctx, h.ID, container.StartOptions{})
}

func (d *DockerRuntime) Stop(ctx context.Context, h Handle) error {
	if d.cli == nil {
		return fmt.Errorf("docker client not initialized")
	}
	d.logInfo("docker: stopping container %s", h.ID)
	timeout := 10
	return d.cli.ContainerStop(ctx, h.ID, container.StopOptions{Timeout: &timeout})
}

func (d *DockerRuntime) Cancel(ctx context.Context, h Handle) error {
	return d.Stop(ctx, h)
}

func (d *DockerRuntime) Inspect(ctx context.Context, h Handle) (InspectResult, error) {
	if d.cli == nil {
		return InspectResult{}, fmt.Errorf("docker client not initialized")
	}
	j, err := d.cli.ContainerInspect(ctx, h.ID)
	if err != nil {
		return InspectResult{}, err
	}
	res := InspectResult{
		Running:   j.State.Running,
		Status:    j.State.Status,
		ExitCode:  j.State.ExitCode,
		OOMKilled: j.State.OOMKilled,
	}
	if startedAt, err := time.Parse(time.RFC3339Nano, j.State.StartedAt); err == nil {
		res.StartedAt = startedAt
	}
	if finishedAt, err := time.Parse(time.RFC3339Nano, j.State.FinishedAt); err == nil {
		res.FinishedAt = finishedAt
	}
	if j.State.Health != nil {
		res.Health = j.State.Health.Status
	}
	if j.NetworkSettings != nil {
		nets := j.NetworkSettings.Networks
		if n, ok := nets[d.connectorNetwork]; ok && n != nil {
			res.Addr = n.IPAddress
		} else if len(nets) == 1 {
			for _, n := range nets {
				if n != nil {
					res.Addr = n.IPAddress
				}
			}
		}
	}
	return res, nil
}

// Logs streams the container's combined stdout+stderr as line chunks until
// the context is cancelled or the stream ends. Non-TTY containers return a
// multiplexed stream (8-byte header + payload per frame) when both streams
// are requested; the 8-byte header is stripped here so the caller sees plain
// lines. Partial lines (no trailing \n yet) are flushed at least every 500ms
// so slow or stalled output surfaces promptly instead of sitting in the
// buffer until the next frame or the stream end. The reader goroutines exit
// when ctx is cancelled (docker client aborts the request) or the stream
// closes — sends are ctx-aware so a stopped consumer cannot leak them, and
// the channel is always closed on exit.
//
// The demux validates every 8-byte header before trusting it: TTY containers
// serve a raw stream with no headers, tools can emit binary output, and a
// torn frame can leave garbage in the header bytes. A malformed header means
// the claimed payload length is attacker/daemon-controlled garbage — the old
// make([]byte, payloadLen) could panic (makeslice: len out of range / OOM) or
// hang on a read that never completes, killing the worker. On any invalid
// header the stream reverts to raw mode: the bytes are replayed as log data
// and everything after them is streamed verbatim, so output keeps flowing.
// On ctx cancel the response body is closed explicitly (a stalled Follow
// read does not unblock on its own) and the demux goroutine is joined before
// the channel closes, so no reader goroutine outlives it.
func (d *DockerRuntime) Logs(ctx context.Context, h Handle) (<-chan []byte, error) {
	if d.cli == nil {
		return nil, fmt.Errorf("docker client not initialized")
	}
	opts := container.LogsOptions{ShowStdout: true, ShowStderr: true, Follow: true}
	if !h.LogsSince.IsZero() {
		opts.Since = h.LogsSince.Format(time.RFC3339Nano)
	}
	rc, err := d.cli.ContainerLogs(ctx, h.ID, opts)
	if err != nil {
		return nil, err
	}
	ch := make(chan []byte, 16)

	// maxLogFrameBytes caps a single multiplexed frame payload. Legitimate
	// frames stay far below this; anything claiming more is a corrupt
	// header and triggers the raw-stream fallback instead of allocating a
	// huge buffer (makeslice panic / OOM / hang on an unreadable frame).
	const maxLogFrameBytes = 10 * 1024 * 1024

	// demuxDone is closed when the frame reader exits, so the outer
	// goroutine can join it before closing the channel — no reader
	// goroutine may outlive the channel.
	demuxDone := make(chan struct{})
	go func() {
		defer rc.Close()
		defer close(ch)
		br := bufio.NewReaderSize(rc, 32*1024)
		w := &lineChunkWriter{ctx: ctx, ch: ch}

		// Demux the socket in its own goroutine: the blocking frame reads
		// must not starve the flush ticker while the stream is idle (no
		// frames = a stalled partial line still gets delivered).
		frames := make(chan []byte, 16)
		go func() {
			defer close(frames)
			defer close(demuxDone)

			// send delivers raw stream bytes to the outer line splitter,
			// aborting when the context is cancelled.
			send := func(p []byte) bool {
				select {
				case frames <- p:
					return true
				case <-ctx.Done():
					return false
				}
			}

			for {
				hdr := make([]byte, 8)
				if _, err := io.ReadFull(br, hdr); err != nil {
					return // EOF, rc closed, or ctx cancelled
				}
				stream := hdr[0]
				payloadLen := binary.BigEndian.Uint32(hdr[4:8])
				if stream > 2 || hdr[1] != 0 || hdr[2] != 0 || hdr[3] != 0 || payloadLen == 0 || payloadLen > maxLogFrameBytes {
					// Not a valid multiplex header: the stream is raw
					// (TTY container), binary output, or a torn frame.
					// Replay the header bytes as stream bytes and switch
					// to raw mode so the log lines keep flowing.
					if !send(hdr) {
						return
					}
					buf := make([]byte, 32*1024)
					for {
						n, err := br.Read(buf)
						if n > 0 && !send(buf[:n]) {
							return
						}
						if err != nil {
							return
						}
					}
				}
				payload := make([]byte, payloadLen)
				if _, err := io.ReadFull(br, payload); err != nil {
					return // torn frame: stop, outer flushes what arrived
				}
				if !send(payload) {
					return
				}
			}
		}()

		flushTicker := time.NewTicker(500 * time.Millisecond)
		defer flushTicker.Stop()
		for {
			select {
			case payload, ok := <-frames:
				if !ok {
					// Stream ended or ctx cancelled: deliver what is left.
					w.flush()
					return
				}
				if w.write(payload) {
					return // ctx cancelled mid-stream
				}
			case <-flushTicker.C:
				if w.flush() {
					return // ctx cancelled mid-flush
				}
			case <-ctx.Done():
				// Unblock the frame reader: closing rc makes its blocking
				// ReadFull/Read return (a stalled Follow stream does not
				// unblock on its own). Join it before returning so no
				// reader goroutine outlives the channel.
				_ = rc.Close()
				<-demuxDone
				return
			}
		}
	}()
	return ch, nil
}

// lineChunkWriter splits demuxed payload bytes into lines and delivers them
// to the channel. Sends are ctx-aware so a stopped consumer cannot leak the
// read goroutine.
type lineChunkWriter struct {
	ctx context.Context
	ch  chan<- []byte
	buf []byte
}

func (w *lineChunkWriter) write(p []byte) bool {
	w.buf = append(w.buf, p...)
	for {
		idx := bytesIndexByte(w.buf, '\n')
		if idx < 0 {
			break
		}
		line := trimCR(w.buf[:idx])
		w.buf = w.buf[idx+1:]
		if len(line) == 0 {
			continue
		}
		if w.send(line) {
			return true // ctx cancelled mid-stream
		}
	}
	return false
}

// flush delivers any buffered partial line. It reports true when the send
// aborted due to ctx cancellation, matching write's contract.
func (w *lineChunkWriter) flush() bool {
	if len(w.buf) == 0 {
		return false
	}
	line := trimCR(w.buf)
	w.buf = nil
	if len(line) == 0 {
		return false
	}
	return w.send(line)
}

func (w *lineChunkWriter) send(line []byte) bool {
	select {
	case w.ch <- line:
		return false
	case <-w.ctx.Done():
		return true
	}
}

func bytesIndexByte(b []byte, c byte) int {
	for i, v := range b {
		if v == c {
			return i
		}
	}
	return -1
}

func trimCR(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\r' || b[len(b)-1] == '\n') {
		b = b[:len(b)-1]
	}
	return b
}

func (d *DockerRuntime) Cleanup(ctx context.Context, h Handle) error {
	if d.cli == nil {
		return nil
	}
	if h.Labels[createIDLabel] != "" {
		_, err := d.removeCreated(ctx, h)
		return err
	}
	if err := d.cli.ContainerRemove(ctx, h.ID, container.RemoveOptions{Force: true}); err != nil && !errdefs.IsNotFound(err) {
		return fmt.Errorf("remove container %s: %w", h.ID, err)
	}
	d.logInfo("docker: removed container %s", h.ID)
	return nil
}

// ReconcileReport summarizes one startup ReconcileOrphans pass.
type ReconcileReport struct {
	StoppedRemoved    int   // tier 1: terminal-state managed containers removed
	OwnRunningRemoved int   // tier 2: running containers stamped with our ownerID
	SkippedForeign    int   // tier 3: running containers kept (other/unknown owner)
	Failed            int   // remove attempts rejected by the engine
	Err               error // the containers could not be listed
}

// ReconcileOrphans enforces the startup ownership policy over every
// oasm-managed container on the engine (Docker labels are the source of
// truth — no state store):
//
//	tier 1  exited/created/dead/removing → always remove: nothing can use
//	        them and they only accumulate across crashes;
//	tier 2  running/paused/restarting AND oasm.worker_id == ownerID
//	        (non-empty) → force remove: a fresh process holds no streams or
//	        exec tokens for them, so they can never be adopted;
//	tier 3  live AND owner different or missing → KEEP: on a shared
//	        docker.sock this may be a sibling worker's live container (a
//	        core-side owner referee lands separately).
//
// ownerID empty (first-ever run: no token) degrades to tier 1
// only — the fail-safe direction. Runs before the worker connects or, without
// an engine at startup, once it is up: containers of this process are kept, so
// tier-2 matches can only be dead predecessors'.
// Best-effort — failures are logged, never fatal.
func (d *DockerRuntime) ReconcileOrphans(ctx context.Context, ownerID string) ReconcileReport {
	var rep ReconcileReport
	if d.cli == nil {
		return rep
	}
	f := filters.NewArgs()
	f.Add("label", "oasm-managed=true")
	list, err := d.cli.ContainerList(ctx, container.ListOptions{All: true, Filters: f})
	if err != nil {
		d.logWarning("docker: orphan reconcile list failed: %v", err)
		rep.Err = err
		return rep
	}
	for _, c := range list {
		if d.bootID != "" && c.Labels[bootIDLabel] == d.bootID {
			continue
		}
		terminal := isTerminalState(c.State)
		ours := ownerID != "" && c.Labels["oasm.worker_id"] == ownerID
		switch {
		case terminal, ours:
			if err := d.cli.ContainerRemove(ctx, c.ID, container.RemoveOptions{Force: true}); err != nil {
				rep.Failed++
				d.logWarning("docker: orphan reconcile: remove %s failed: %v", shortID(c.ID), err)
				continue
			}
			if terminal {
				rep.StoppedRemoved++
			} else {
				rep.OwnRunningRemoved++
			}
		default:
			rep.SkippedForeign++
			d.logInfo("docker: orphan: keeping foreign running container %s owner=%q state=%q",
				shortID(c.ID), c.Labels["oasm.worker_id"], c.State)
		}
	}
	d.logInfo("docker: orphan reconcile: removed_stopped=%d removed_own_running=%d foreign_kept=%d failed=%d owner_id=%q",
		rep.StoppedRemoved, rep.OwnRunningRemoved, rep.SkippedForeign, rep.Failed, ownerID)
	return rep
}

// isTerminalState reports whether a container state is dead weight that can
// never serve another execution (tier 1). Everything else — running, paused,
// restarting, unknown — counts as live and requires ownership proof.
func isTerminalState(state string) bool {
	switch state {
	case "exited", "created", "dead", "removing":
		return true
	default:
		return false
	}
}

// shortID trims a Docker ID to the conventional 12 chars for log lines.
func shortID(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

// directEgressNetwork gives direct-egress containers a route out when the
// connector network is internal.
const directEgressNetwork = "bridge"

// goesDirect reports whether a container skips the egress proxy: its manifest
// says egress: direct, or the proxy is off (kill switch or failed listener),
// which means direct egress for every image, not no egress at all on an
// internal connector network.
func (d *DockerRuntime) goesDirect(spec JobSpec) bool {
	return spec.DirectEgress || !d.egressEnabled || d.egressAddr == ""
}

// EgressConfig carries the worker-local egress proxy address into container
// creation. Addr is the resolved dial address (host:port); empty disables
// injection. GrpcHost is core-api's address, always bypassed via NO_PROXY.
type EgressConfig struct {
	Addr     string
	GrpcHost string
	Enabled  bool
	// DNSResolvers is the comma-separated "host:port" list for
	// OASM_DNS_RESOLVERS (the worker's WORKER_DNS_RESOLVERS); empty = unset.
	DNSResolvers string
}

// WithEgressPort derives the egress dial address from the resolved connector
// dial address by swapping the port. A bare host gets the port appended; an
// empty address stays empty (egress disabled).
func WithEgressPort(connectorAddr string, egressPort int) string {
	if connectorAddr == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(connectorAddr); err == nil {
		return net.JoinHostPort(host, strconv.Itoa(egressPort))
	}
	return net.JoinHostPort(strings.Trim(connectorAddr, "[]"), strconv.Itoa(egressPort))
}

// ConnectorAddr returns the resolved dial address containers use to reach
// the worker (host:port). Used to derive sibling listener addresses.
func (d *DockerRuntime) ConnectorAddr() string {
	return d.connectorAddr
}

// CanRouteUpstream reports whether a proxied container cannot go around the
// egress proxy: the listener is up at a known dial address and the connector
// network is internal (no route out but the proxy). If the listener later
// dies, such a container has no route out at all: it fails closed.
func (d *DockerRuntime) CanRouteUpstream() bool {
	return d.egressEnabled && d.egressAddr != "" && d.connectorNetwork != "" && d.connectorNetworkInternal
}

// ConnectorNetworkInternal inspects the connector network and records
// whether the engine marks it internal (call once at startup, before
// Create). An error, or no network, records false.
func (d *DockerRuntime) ConnectorNetworkInternal(ctx context.Context) (bool, error) {
	if d.cli == nil {
		d.connectorNetworkInternal = false
		return false, errors.New("docker client not initialized")
	}
	internal, err := networkInternal(ctx, d.cli, d.connectorNetwork)
	d.connectorNetworkInternal = internal
	return internal, err
}

func networkInternal(ctx context.Context, di dockerInspector, name string) (bool, error) {
	if name == "" {
		return false, nil
	}
	n, err := di.NetworkInspect(ctx, name, network.InspectOptions{})
	if err != nil {
		return false, fmt.Errorf("inspect connector network %q: %w", name, err)
	}
	return n.Internal, nil
}

// ConfigureEgress wires the resolved egress dial address and enable flag
// (call once at startup after listening; safe before Create).
func (d *DockerRuntime) ConfigureEgress(addr, grpcHost string, enabled bool) {
	d.egressAddr = addr
	d.egressGrpcHost = grpcHost
	d.egressEnabled = enabled
}

// ConfigureDNSResolvers sets the resolvers connectors are told to use
// (OASM_DNS_RESOLVERS); empty leaves the variable out.
func (d *DockerRuntime) ConfigureDNSResolvers(resolvers string) {
	d.dnsResolvers = resolvers
}

// buildContainerEnv constructs the env var slice for a connector container.
// IMPORTANT (Phase 2 warm pool): this env is FIRST-RUN ONLY. A reused idle
// container keeps its original env; per-job inputs and the config profile
// (OASM_CONFIG) travel in-band via the ExecuteJob message instead, and the
// SDK merges them over the stale env (see sdk/runtime/runtime.go).
// WORKER_GRPC_ADDR is the verbatim dial address (a bracketed IPv6 override
// stays bracketed); WORKER_GRPC_HOST/_PORT are the same address split for
// SDKs that need host and port separately (host is bare — brackets stripped).
// An address without a port (e.g. a bare service-name override) emits
// WORKER_GRPC_HOST only. WORKER_TOKEN prefers the per-execution single-use
// token (spec.ConnectorToken, set by the Manager) and falls back to the
// legacy shared secret (connectorToken) for back-compat.
func buildContainerEnv(spec JobSpec, connectorAddr, connectorToken, execID string, egress EgressConfig) []string {
	// Single-use per-execution token wins; the shared secret is the legacy
	// fallback for direct runtime users that never went through the Manager.
	workerToken := connectorToken
	if spec.ConnectorToken != "" {
		workerToken = spec.ConnectorToken
	}
	var env []string
	if !spec.NoConnector {
		env = append(env,
			"WORKER_GRPC_ADDR="+connectorAddr,
			"WORKER_TOKEN="+workerToken,
			"EXECUTION_ID="+execID,
		)
		if host, port, err := net.SplitHostPort(connectorAddr); err == nil {
			env = append(env, "WORKER_GRPC_HOST="+host, "WORKER_GRPC_PORT="+port)
		} else {
			env = append(env, "WORKER_GRPC_HOST="+connectorAddr)
		}
	}
	env = append(env,
		"JOB_ID="+spec.JobID,
		"TOOL="+spec.Tool,
		"TRACE_ID="+spec.TraceID,
		// Cache dirs: HOME/XDG_CACHE_HOME pinned under /tmp (writable with
		// ReadonlyRootfs false or not, and ephemeral via the Tmpfs mount) so
		// tools never scatter dotfiles into the image layer.
		"HOME=/tmp",
		"XDG_CACHE_HOME=/tmp/.cache",
	)

	// Egress proxy (Phase PR1): route container traffic through the
	// worker-local listener. Always emit the marker so connectors can tell
	// proxied runs from direct ones; emit proxy vars only when enabled with
	// a resolved address. The per-execution token is the proxy credential —
	// the same token the connector presents on Register.
	if egress.Enabled && egress.Addr != "" {
		host, port, err := net.SplitHostPort(egress.Addr)
		if err != nil {
			host, port = egress.Addr, "26277"
		}
		// Token in the password slot, fixed user: with a user and no
		// password git asks for the proxy password and, prompts disabled,
		// aborts the clone (#944). The proxy accepts the token in either
		// slot. url.UserPassword escapes a legacy secret carrying @ or :.
		proxyHost := net.JoinHostPort(host, port)
		proxyUser := url.UserPassword("oasm", workerToken)
		httpProxy := (&url.URL{Scheme: "http", User: proxyUser, Host: proxyHost}).String()
		socksProxy := (&url.URL{Scheme: "socks5h", User: proxyUser, Host: proxyHost}).String()
		if spec.ProxyEnv != "" {
			// The one variable the image reads, and no NO_PROXY bypass list.
			env = append(env, spec.ProxyEnv+"="+socksProxy, "WORKER_EGRESS_PROXY=on")
			return append(env, spec.Env...)
		}
		env = append(env,
			"HTTP_PROXY="+httpProxy,
			"HTTPS_PROXY="+httpProxy,
			"http_proxy="+httpProxy,
			"https_proxy="+httpProxy,
			"ALL_PROXY="+socksProxy,
			"all_proxy="+socksProxy,
			"WORKER_EGRESS_PROXY=on",
		)
		noProxy := []string{"localhost", "127.0.0.1", "::1", host}
		if egress.GrpcHost != "" {
			noProxy = append(noProxy, egress.GrpcHost)
		}
		env = append(env, "NO_PROXY="+strings.Join(noProxy, ","), "no_proxy="+strings.Join(noProxy, ","))
	} else {
		env = append(env, "WORKER_EGRESS_PROXY=off")
	}

	if egress.DNSResolvers != "" {
		env = append(env, "OASM_DNS_RESOLVERS="+egress.DNSResolvers)
	}

	// Inject connector config profile as OASM_CONFIG JSON when present, for
	// connectors built on an SDK that reads it only from the env. A connector
	// whose manifest says configInband gets it in ExecuteJob only.
	if len(spec.Config) > 0 && !spec.ConfigInband {
		if b, err := json.Marshal(spec.Config); err == nil {
			env = append(env, "OASM_CONFIG="+string(b))
		} else {
			fmt.Fprintf(os.Stderr, "WARNING: failed to marshal OASM_CONFIG for job %s: %v\n", spec.JobID, err)
		}
	}

	return append(env, spec.Env...)
}

package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/filters"
	"github.com/docker/docker/api/types/image"
	"github.com/docker/docker/api/types/mount"
	"github.com/docker/docker/client"
	"github.com/docker/docker/errdefs"
	"github.com/docker/docker/pkg/stdcopy"
)

// Agent shell commands (remote execute COMMAND) run in one container per
// agent session instead of `sh -c` on the worker host. On a shared global
// worker the host holds the platform cloud key, the join token and
// docker.sock; the sandbox gets none of them — only a read-only tools mount.
const (
	AgentSandboxLabel        = "oasm.agent_sandbox"
	agentSandboxSessionLabel = "oasm.session_id"
	agentSandboxOwnerLabel   = "oasm.worker_id"

	agentSandboxDefaultImage = "oasm/oasm-worker:latest"
	agentSandboxWorkdir      = "/workspace"
	agentSandboxUser         = "1000:1000"
	// agentSandboxToolsFallback is where tools are mounted when the worker's
	// own tool path is not a POSIX path (a Windows host worker).
	agentSandboxToolsFallback = "/opt/oasm-tools"
	agentSandboxBasePath      = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

	agentSandboxPidsLimit = 512
	agentSandboxMemory    = 1 << 30 // 1 GiB, swap disabled (MemorySwap == Memory)
	agentSandboxNanoCPUs  = 1e9     // 1 CPU
)

// ErrSandboxSessionClosed is returned when a command races its session's
// teardown; the caller reports it as a command error.
var ErrSandboxSessionClosed = errors.New("agent sandbox session closed")

// errSandboxImagePulling is a command's answer while its image downloads.
var errSandboxImagePulling = errors.New("the agent sandbox image is downloading, retry in a minute")

// errEngineAbsent marks a NewSandboxEngine error for which IsEngineAbsent holds.
// Not fs.ErrNotExist itself: a missing TLS certificate is one of those too.
var errEngineAbsent = errors.New("no container engine")

// sandboxPullWait is how long a command waits for a pull, well under what core
// waits for the command. A var (not const) so tests can shrink it.
var sandboxPullWait = 30 * time.Second

// sandboxPullTimeout bounds a pull, which no command's end stops.
const sandboxPullTimeout = 15 * time.Minute

// NewSandboxEngine connects to the Docker engine for the agent sandbox alone.
// Unlike NewDockerRuntime it needs no connector address, so a worker whose
// connector setup is incomplete still sandboxes agent commands.
func NewSandboxEngine(ctx context.Context, log Logger) (*DockerRuntime, error) {
	host := resolveHost("", os.Getenv("DOCKER_HOST"), os.Getenv("WORKER_DOCKER_HOST"), goruntime.GOOS)
	if path, ok := strings.CutPrefix(host, "unix://"); ok {
		if _, err := os.Stat(path); err != nil {
			return nil, engineError(err, err)
		}
	}
	cli, err := client.NewClientWithOpts(client.FromEnv, client.WithHost(host), client.WithAPIVersionNegotiation())
	if err != nil {
		return nil, fmt.Errorf("docker client: %w", err)
	}
	pctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if _, err := cli.Ping(pctx); err != nil {
		var dialErr error
		if strings.HasPrefix(host, "npipe://") {
			// The client's own error does not keep the cause.
			var conn net.Conn
			if conn, dialErr = cli.Dialer()(pctx); dialErr == nil {
				_ = conn.Close()
			}
		}
		_ = cli.Close()
		return nil, engineError(err, dialErr)
	}
	d := &DockerRuntime{cli: cli, host: host, logger: log}
	d.ProbeCPUQuota(ctx)
	return d, nil
}

// engineError wraps err, and marks it when dialErr says that the engine's socket
// or pipe does not exist.
func engineError(err, dialErr error) error {
	if errors.Is(dialErr, fs.ErrNotExist) {
		return fmt.Errorf("docker engine: %w: %w", errEngineAbsent, err)
	}
	return fmt.Errorf("docker engine: %w", err)
}

// IsEngineAbsent reports whether NewSandboxEngine found no socket or pipe of an
// engine. One that refuses this user, does not answer, or cannot be used with
// the configured certificates is there.
func IsEngineAbsent(err error) bool { return errors.Is(err, errEngineAbsent) }

// AgentSandboxOptions configures NewAgentSandbox.
type AgentSandboxOptions struct {
	// Image overrides the sandbox image. Empty = the worker's own container
	// image when containerized, else oasm/oasm-worker:latest.
	Image string
	// ToolPath is the worker's absolute tool directory.
	ToolPath string
	// ToolsSource overrides what is mounted at the tool path: a volume name or
	// an absolute host path. Empty = auto-detect.
	ToolsSource string
	// OwnerID returns the worker ownership fingerprint stamped as
	// oasm.worker_id (grpcclient.OwnerID). Evaluated per create: the first-ever
	// run only has an identity after Join.
	OwnerID func() string
}

// AgentSandboxSpec is the input of BuildAgentSandboxConfig.
type AgentSandboxSpec struct {
	Image       string
	SessionID   string
	OwnerID     string
	ToolsMount  *mount.Mount // nil = no tools mount
	ToolsTarget string       // tool dir inside the sandbox, first on PATH
	// CPUQuotaUnsupported drops the CPU limit on daemons without CFS quota (#734).
	CPUQuotaUnsupported bool
}

// AgentSandbox owns the per-session sandbox containers of one worker.
type AgentSandbox struct {
	cli        *client.Client
	image      string
	toolsMount *mount.Mount // guarded by mu
	// toolsDetected: toolsMount is a guess, dropped when the engine refuses it.
	toolsDetected bool
	toolsTarget   string
	ownerID       func() string
	// cpuQuotaUnsupported mirrors DockerRuntime.cpuQuotaUnsupported.
	cpuQuotaUnsupported bool
	logger              Logger

	mu       sync.Mutex
	sessions map[string]*sandboxSession
	pull     *sandboxPull // the pull in flight, nil when none
}

// sandboxPull is one image pull the commands that need it share.
type sandboxPull struct {
	done chan struct{}
	err  error // set before done is closed
}

type sandboxSession struct {
	mu          sync.Mutex
	containerID string
	closed      bool
}

// NewAgentSandbox builds the sandbox on the runtime's Docker client. It fails
// when the engine does not answer, so the caller never advertises a sandbox
// it cannot deliver.
func NewAgentSandbox(ctx context.Context, rt *DockerRuntime, opts AgentSandboxOptions) (*AgentSandbox, error) {
	if rt == nil || rt.cli == nil {
		return nil, fmt.Errorf("docker runtime unavailable")
	}
	if _, err := rt.cli.Ping(ctx); err != nil {
		return nil, fmt.Errorf("docker engine unreachable: %w", err)
	}
	self := inspectSelfContainer(ctx, rt.cli)
	target := sandboxToolsTarget(opts.ToolPath)
	ownerID := opts.OwnerID
	if ownerID == nil {
		ownerID = func() string { return "" }
	}
	return &AgentSandbox{
		cli:                 rt.cli,
		image:               resolveSandboxImage(opts.Image, self),
		toolsMount:          resolveSandboxToolsMount(opts.ToolsSource, opts.ToolPath, target, self),
		toolsDetected:       opts.ToolsSource == "",
		toolsTarget:         target,
		ownerID:             ownerID,
		logger:              rt.logger,
		cpuQuotaUnsupported: rt.cpuQuotaUnsupported.Load(),
		sessions:            make(map[string]*sandboxSession),
	}, nil
}

// Image returns the resolved sandbox image (for startup logging).
func (s *AgentSandbox) Image() string { return s.image }

// ToolsMount returns the resolved tools mount, nil when none.
func (s *AgentSandbox) ToolsMount() *mount.Mount { return s.toolsMount }

// inspectSelfContainer returns the worker's own container when it runs in
// one. Docker sets the hostname to the short container id; the id/hostname
// cross-check keeps a host whose name happens to match some container from
// adopting that container's image and mounts.
func inspectSelfContainer(ctx context.Context, cli *client.Client) *container.InspectResponse {
	hostname, err := os.Hostname()
	if err != nil || hostname == "" {
		return nil
	}
	j, err := cli.ContainerInspect(ctx, hostname)
	if err != nil || j.ContainerJSONBase == nil || j.Config == nil {
		return nil
	}
	if !strings.HasPrefix(j.ID, hostname) && j.Config.Hostname != hostname {
		return nil
	}
	return &j
}

// resolveSandboxImage: explicit override > the worker's own image (by id, so
// it is the exact image already present on the engine) > the default tag.
func resolveSandboxImage(override string, self *container.InspectResponse) string {
	if override != "" {
		return override
	}
	if self != nil && self.ContainerJSONBase != nil {
		if self.Image != "" {
			return self.Image
		}
		if self.Config != nil && self.Config.Image != "" {
			return self.Config.Image
		}
	}
	return agentSandboxDefaultImage
}

// sandboxToolsTarget is the tool dir inside the sandbox: the worker's own
// path so tool paths in agent prompts stay valid, unless it is not a POSIX
// path (Windows host worker).
func sandboxToolsTarget(toolPath string) string {
	if strings.HasPrefix(toolPath, "/") {
		return toolPath
	}
	return agentSandboxToolsFallback
}

// resolveSandboxToolsMount decides what backs the read-only tools mount:
//   - override: absolute path = bind, anything else = volume name;
//   - containerized worker: the worker's own mount at the tool path (volume
//     name for volumes, Source for binds); none = tools live in the worker's
//     image layer and cannot be shared, so no mount;
//   - host worker: the host tool path itself.
func resolveSandboxToolsMount(override, toolPath, target string, self *container.InspectResponse) *mount.Mount {
	ro := func(t mount.Type, src string) *mount.Mount {
		return &mount.Mount{Type: t, Source: src, Target: target, ReadOnly: true}
	}
	if override != "" {
		if isAbsHostPath(override) {
			return ro(mount.TypeBind, override)
		}
		return ro(mount.TypeVolume, override)
	}
	if self != nil {
		for _, m := range self.Mounts {
			if m.Destination != toolPath {
				continue
			}
			switch m.Type {
			case mount.TypeVolume:
				if m.Name != "" {
					return ro(mount.TypeVolume, m.Name)
				}
			case mount.TypeBind:
				if m.Source != "" {
					return ro(mount.TypeBind, m.Source)
				}
			}
		}
		return nil
	}
	if toolPath == "" {
		return nil
	}
	return ro(mount.TypeBind, toolPath)
}

// isAbsHostPath accepts POSIX and Windows absolute paths regardless of the
// worker's own OS: the engine host decides how the bind source is read.
func isAbsHostPath(p string) bool {
	if strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\\`) {
		return true
	}
	return len(p) >= 3 && p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}

// agentSandboxEnv is the complete environment of sandboxed commands.
func agentSandboxEnv(toolsTarget string) []string {
	if toolsTarget == "" {
		toolsTarget = agentSandboxToolsFallback
	}
	return []string{
		"PATH=" + toolsTarget + ":" + agentSandboxBasePath,
		"HOME=" + agentSandboxWorkdir,
	}
}

// agentSandboxExecCmd wraps an agent command for exec. `env -i` drops the
// image's baked-in ENV (the worker image sets WORKER_* defaults, and a custom
// image could bake anything), so the command sees only agentSandboxEnv.
func agentSandboxExecCmd(toolsTarget, command string) []string {
	cmd := append([]string{"env", "-i"}, agentSandboxEnv(toolsTarget)...)
	// On a line of its own, so that the shell runs it before it parses the
	// command: syntax errors reach the agent too.
	return append(cmd, "sh", "-c", "exec 2>&1\n"+command)
}

// BuildAgentSandboxConfig is the full container definition of a session
// sandbox. Pure so the hardening is unit-testable without an engine.
//
// Env is built from scratch — never the worker's — so the API key, connector
// token and token-file path cannot leak. No docker.sock, no state mount, no
// host binds besides the read-only tools mount. Workspace and /tmp are
// size-capped tmpfs, so session files die with the container.
func BuildAgentSandboxConfig(spec AgentSandboxSpec) (*container.Config, *container.HostConfig) {
	labels := map[string]string{
		AgentSandboxLabel:        "true",
		agentSandboxSessionLabel: spec.SessionID,
	}
	if spec.OwnerID != "" {
		labels[agentSandboxOwnerLabel] = spec.OwnerID
	}
	cfg := &container.Config{
		Image:      spec.Image,
		Entrypoint: []string{"sleep", "infinity"},
		User:       agentSandboxUser,
		WorkingDir: agentSandboxWorkdir,
		Env:        agentSandboxEnv(spec.ToolsTarget),
		Labels:     labels,
	}
	pids := int64(agentSandboxPidsLimit)
	hc := &container.HostConfig{
		NetworkMode:    "bridge",
		ReadonlyRootfs: true,
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges:true"},
		Tmpfs: map[string]string{
			agentSandboxWorkdir: "rw,nosuid,nodev,size=512m,mode=1777",
			"/tmp":              "rw,nosuid,nodev,size=256m,mode=1777",
		},
		Resources: container.Resources{
			PidsLimit:  &pids,
			Memory:     agentSandboxMemory,
			MemorySwap: agentSandboxMemory,
		},
	}
	if !spec.CPUQuotaUnsupported {
		hc.Resources.NanoCPUs = agentSandboxNanoCPUs
	}
	if spec.ToolsMount != nil {
		hc.Mounts = []mount.Mount{*spec.ToolsMount}
	}
	return cfg, hc
}

// Exec runs command in the session's sandbox (created on first use) and
// streams its combined output to out in arrival order. It returns the real
// exit code. Cancelling ctx removes the session container so the command
// stops; the next command of that session gets a fresh container.
func (s *AgentSandbox) Exec(ctx context.Context, sessionID, command string, out func([]byte) error) (int, error) {
	containerID, err := s.ensure(ctx, sessionID)
	if err != nil {
		return -1, err
	}
	created, err := s.execCreate(ctx, containerID, command)
	if err != nil && isContainerGone(err) {
		// Removed or stopped outside this session (prune, OOM, a sibling
		// worker's orphan sweep): replace it once instead of failing every
		// later command of the session
		s.forget(sessionID, containerID)
		if containerID, err = s.ensure(ctx, sessionID); err != nil {
			return -1, err
		}
		created, err = s.execCreate(ctx, containerID, command)
	}
	if err != nil {
		return -1, fmt.Errorf("sandbox exec create: %w", err)
	}
	att, err := s.cli.ContainerExecAttach(ctx, created.ID, container.ExecAttachOptions{})
	if err != nil {
		return -1, fmt.Errorf("sandbox exec attach: %w", err)
	}
	defer att.Close()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			_ = s.Close(cctx, sessionID)
			cancel()
			att.Close()
		case <-done:
		}
	}()

	w := &sandboxOutputWriter{out: out}
	_, copyErr := stdcopy.StdCopy(w, w, att.Reader)
	if ctx.Err() != nil {
		return -1, ctx.Err()
	}
	if w.err != nil {
		return -1, w.err
	}
	if copyErr != nil && !errors.Is(copyErr, io.EOF) {
		return -1, fmt.Errorf("sandbox exec output: %w", copyErr)
	}
	return s.execExitCode(ctx, created.ID)
}

func (s *AgentSandbox) execCreate(ctx context.Context, containerID, command string) (container.ExecCreateResponse, error) {
	return s.cli.ContainerExecCreate(ctx, containerID, container.ExecOptions{
		User:         agentSandboxUser,
		WorkingDir:   agentSandboxWorkdir,
		AttachStdout: true,
		AttachStderr: true,
		Cmd:          agentSandboxExecCmd(s.toolsTarget, command),
	})
}

// isContainerGone reports an exec-create failure caused by the container
// no longer existing or running.
func isContainerGone(err error) bool {
	return errdefs.IsNotFound(err) || errdefs.IsConflict(err) ||
		strings.Contains(err.Error(), "is not running")
}

// forget drops the session's cached container if it is still containerID,
// removing whatever is left of it, so the next ensure creates a new one.
func (s *AgentSandbox) forget(sessionID, containerID string) {
	s.mu.Lock()
	sess, ok := s.sessions[sessionID]
	s.mu.Unlock()
	if !ok {
		return
	}
	sess.mu.Lock()
	if sess.containerID == containerID {
		sess.containerID = ""
	}
	sess.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = s.cli.ContainerRemove(ctx, containerID, container.RemoveOptions{Force: true})
	s.logWarning("agent sandbox: container %s of session %s was gone, replacing it", shortID(containerID), sessionID)
}

// execExitCode reads the exit code once the exec has finished. The output
// stream can close a moment before the engine marks the exec stopped, so a
// still-Running exec is polled briefly instead of reporting a bogus 0.
func (s *AgentSandbox) execExitCode(ctx context.Context, execID string) (int, error) {
	for i := 0; ; i++ {
		insp, err := s.cli.ContainerExecInspect(ctx, execID)
		if err != nil {
			return -1, fmt.Errorf("sandbox exec inspect: %w", err)
		}
		if !insp.Running || i >= 50 {
			return insp.ExitCode, nil
		}
		select {
		case <-ctx.Done():
			return -1, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// sandboxOutputWriter forwards demuxed output chunks; a send failure aborts
// the copy and is reported instead of the copy error.
type sandboxOutputWriter struct {
	out func([]byte) error
	err error
}

func (w *sandboxOutputWriter) Write(p []byte) (int, error) {
	if w.err != nil {
		return 0, w.err
	}
	chunk := make([]byte, len(p))
	copy(chunk, p)
	if err := w.out(chunk); err != nil {
		w.err = err
		return 0, err
	}
	return len(p), nil
}

// ensure returns the session's running container, creating it on first use.
// The per-session lock serializes concurrent first commands of one session.
func (s *AgentSandbox) ensure(ctx context.Context, sessionID string) (string, error) {
	s.mu.Lock()
	sess, ok := s.sessions[sessionID]
	if !ok {
		sess = &sandboxSession{}
		s.sessions[sessionID] = sess
	}
	s.mu.Unlock()

	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return "", ErrSandboxSessionClosed
	}
	if sess.containerID != "" {
		return sess.containerID, nil
	}
	id, err := s.create(ctx, sessionID)
	if err != nil {
		return "", err
	}
	sess.containerID = id
	return id, nil
}

func (s *AgentSandbox) create(ctx context.Context, sessionID string) (string, error) {
	if err := s.ensureImage(ctx); err != nil {
		return "", err
	}
	s.mu.Lock()
	tools := s.toolsMount
	s.mu.Unlock()
	cfg, hc := BuildAgentSandboxConfig(AgentSandboxSpec{
		Image:               s.image,
		SessionID:           sessionID,
		OwnerID:             s.ownerID(),
		ToolsMount:          tools,
		ToolsTarget:         s.toolsTarget,
		CPUQuotaUnsupported: s.cpuQuotaUnsupported,
	})
	name := agentSandboxName(sessionID)
	resp, err := s.cli.ContainerCreate(ctx, cfg, hc, nil, nil, name)
	if err != nil && tools != nil && s.toolsDetected && strings.Contains(err.Error(), "bind source path does not exist") {
		s.logWarning("agent sandbox: the engine does not see %s, running without the tools mount (WORKER_AGENT_SANDBOX_TOOLS_SOURCE sets it)", tools.Source)
		s.mu.Lock()
		s.toolsMount = nil
		s.mu.Unlock()
		hc.Mounts = nil
		resp, err = s.cli.ContainerCreate(ctx, cfg, hc, nil, nil, name)
	}
	if err != nil && errdefs.IsConflict(err) {
		name = agentSandboxName(sessionID)
		resp, err = s.cli.ContainerCreate(ctx, cfg, hc, nil, nil, name)
	}
	if err != nil {
		if !createRefused(err) {
			s.removeFailedCreate(ctx, name)
		}
		return "", fmt.Errorf("sandbox create: %w", err)
	}
	if err := s.cli.ContainerStart(ctx, resp.ID, container.StartOptions{}); err != nil {
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sandboxRemoveTimeout)
		defer cancel()
		_ = s.remove(rctx, resp.ID)
		return "", fmt.Errorf("sandbox start: %w", err)
	}
	s.logInfo("agent sandbox: started %s for session %s (image %s)", shortID(resp.ID), sessionID, s.image)
	return resp.ID, nil
}

// PrepareImage starts pulling the sandbox image if the engine lacks it, so the
// first command need not wait for it.
func (s *AgentSandbox) PrepareImage() {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := s.cli.ImageInspect(ctx, s.image); err != nil {
		s.startPull()
	}
}

// ensureImage waits a while for the sandbox image when the engine lacks it.
func (s *AgentSandbox) ensureImage(ctx context.Context) error {
	if _, err := s.cli.ImageInspect(ctx, s.image); err == nil {
		return nil
	}
	p := s.startPull()
	select {
	case <-p.done:
		return p.err
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(sandboxPullWait):
		return errSandboxImagePulling
	}
}

// startPull returns the pull in flight, starting one if there is none.
func (s *AgentSandbox) startPull() *sandboxPull {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pull != nil {
		return s.pull
	}
	p := &sandboxPull{done: make(chan struct{})}
	s.pull = p
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), sandboxPullTimeout)
		defer cancel()
		p.err = s.pullImage(ctx)
		if p.err != nil {
			s.logWarning("agent sandbox: %v", p.err)
		}
		s.mu.Lock()
		s.pull = nil
		s.mu.Unlock()
		close(p.done)
	}()
	return p
}

func (s *AgentSandbox) pullImage(ctx context.Context) error {
	s.logInfo("agent sandbox: pulling image %s", s.image)
	r, err := s.cli.ImagePull(ctx, s.image, image.PullOptions{})
	if err != nil {
		return fmt.Errorf("sandbox image pull %s: %w", s.image, err)
	}
	_, _ = io.Copy(io.Discard, r)
	r.Close()
	if _, err := s.cli.ImageInspect(ctx, s.image); err != nil {
		return fmt.Errorf("sandbox image %s unavailable after pull: %w", s.image, err)
	}
	return nil
}

// agentSandboxName is oasm-agent-<session-slug>-<rand4>.
func agentSandboxName(sessionID string) string {
	slug := sanitizeToolName(sessionID)
	if len(slug) > 40 {
		slug = strings.Trim(slug[:40], "-")
	}
	return fmt.Sprintf("oasm-agent-%s-%s", slug, randHex4())
}

// Close force-removes the session's container. Safe to call repeatedly and
// concurrently with Exec: a command racing the close gets
// ErrSandboxSessionClosed instead of resurrecting the container.
func (s *AgentSandbox) Close(ctx context.Context, sessionID string) error {
	s.mu.Lock()
	sess, ok := s.sessions[sessionID]
	delete(s.sessions, sessionID)
	s.mu.Unlock()
	if !ok {
		return nil
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	sess.closed = true
	if sess.containerID == "" {
		return nil
	}
	id := sess.containerID
	sess.containerID = ""
	if err := s.remove(ctx, id); err != nil {
		return err
	}
	s.logInfo("agent sandbox: removed %s for session %s", shortID(id), sessionID)
	return nil
}

const sandboxRemoveTimeout = 30 * time.Second

// sandboxRemoveRetry is a var (not const) so tests can shrink it.
var sandboxRemoveRetry = 10 * time.Second

// remove force-removes a container. Its command would run on, so a removal the
// engine refuses is tried again until it works: no session names it any more.
func (s *AgentSandbox) remove(ctx context.Context, id string) error {
	err := s.cli.ContainerRemove(ctx, id, container.RemoveOptions{Force: true})
	if err == nil || errdefs.IsNotFound(err) {
		return nil
	}
	s.logWarning("agent sandbox: %s could not be removed, trying again until it is: %v", shortID(id), err)
	go func() {
		for {
			time.Sleep(sandboxRemoveRetry)
			ctx, cancel := context.WithTimeout(context.Background(), sandboxRemoveTimeout)
			err := s.cli.ContainerRemove(ctx, id, container.RemoveOptions{Force: true})
			cancel()
			if err == nil || errdefs.IsNotFound(err) {
				s.logInfo("agent sandbox: removed %s after a failed attempt", shortID(id))
				return
			}
		}
	}()
	return fmt.Errorf("sandbox remove %s: %w", shortID(id), err)
}

// removeFailedCreate removes the container the engine may still make after a
// create that was called off, looking for it a few times.
func (s *AgentSandbox) removeFailedCreate(ctx context.Context, name string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), failedCreateTimeout)
	defer cancel()
	for attempt := range failedCreateChecks {
		if attempt > 0 {
			time.Sleep(failedCreateRetryDelay)
		}
		err := s.cli.ContainerRemove(ctx, name, container.RemoveOptions{Force: true})
		if err == nil {
			return
		}
		if !errdefs.IsNotFound(err) {
			_ = s.remove(ctx, name)
			return
		}
	}
}

// CloseAll removes every session container (worker shutdown).
func (s *AgentSandbox) CloseAll(ctx context.Context) {
	s.mu.Lock()
	ids := make([]string, 0, len(s.sessions))
	for id := range s.sessions {
		ids = append(ids, id)
	}
	s.mu.Unlock()
	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Go(func() {
			if err := s.Close(ctx, id); err != nil {
				s.logWarning("agent sandbox: %v", err)
			}
		})
	}
	wg.Wait()
}

// ReconcileOrphans removes sandbox containers a previous run of this worker
// left behind (crash, kill -9), plus any terminal-state sandbox. A live
// sandbox of another owner may belong to a sibling worker on a shared engine
// and is kept. Call once at startup, before the remote execute stream opens.
func (s *AgentSandbox) ReconcileOrphans(ctx context.Context, ownerID string) (removed int) {
	f := filters.NewArgs()
	f.Add("label", AgentSandboxLabel+"=true")
	list, err := s.cli.ContainerList(ctx, container.ListOptions{All: true, Filters: f})
	if err != nil {
		s.logWarning("agent sandbox: orphan list failed: %v", err)
		return 0
	}
	for _, c := range list {
		ours := ownerID != "" && c.Labels[agentSandboxOwnerLabel] == ownerID
		if !ours && !isTerminalState(c.State) {
			continue
		}
		if err := s.cli.ContainerRemove(ctx, c.ID, container.RemoveOptions{Force: true}); err != nil {
			s.logWarning("agent sandbox: orphan remove %s failed: %v", shortID(c.ID), err)
			continue
		}
		removed++
	}
	if removed > 0 {
		s.logInfo("agent sandbox: removed %d orphan sandbox container(s)", removed)
	}
	return removed
}

func (s *AgentSandbox) logInfo(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Info(msg, args...)
	}
}

func (s *AgentSandbox) logWarning(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Warning(msg, args...)
	}
}

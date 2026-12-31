package worker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	pb "oasm-worker/internal/gen/workers"

	"oasm-worker/internal/grpcclient"
	"oasm-worker/internal/runtime"
)

// agentCommandSandbox runs agent shell commands in an isolated per-session
// container (runtime.AgentSandbox). nil means the legacy host `sh -c` path.
type agentCommandSandbox interface {
	Exec(ctx context.Context, sessionID, command string, out func([]byte) error) (int, error)
	Close(ctx context.Context, sessionID string) error
}

// unavailableSandbox is the fail-closed stand-in used when the sandbox was
// requested but cannot run: every command errors instead of silently
// falling back to the host, where it could read the worker's secrets.
type unavailableSandbox struct{ err error }

func (u unavailableSandbox) Exec(context.Context, string, string, func([]byte) error) (int, error) {
	return -1, u.err
}

func (u unavailableSandbox) Close(context.Context, string) error { return nil }

// selectCommandSandbox picks how agent commands run: host exec when the
// sandbox is disabled, the sandbox when it initialized, else fail closed.
// Returns an untyped nil for the host path so callers can test against nil.
func selectCommandSandbox(enabled bool, sb *runtime.AgentSandbox, initErr error) agentCommandSandbox {
	if !enabled {
		return nil
	}
	if sb == nil {
		if initErr == nil {
			initErr = errors.New("docker runtime unavailable")
		}
		return unavailableSandbox{err: fmt.Errorf("agent sandbox unavailable: %w", initErr)}
	}
	return sb
}

// remoteResultSender is what a command uses to report its result.
type remoteResultSender interface {
	SendStdout(ctx context.Context, data []byte) error
	SendExit(ctx context.Context, exitCode int32) error
	SendError(ctx context.Context, errMsg string) error
}

// commandSender reports one command's results under that command's ids. The
// handler's own SendStdout/SendExit/SendError use the ids of the latest
// event, which Next() overwrites while earlier commands are still running.
type commandSender struct {
	h         *grpcclient.RemoteExecuteHandler
	sessionID string
	cmdID     string
}

func (c commandSender) SendStdout(ctx context.Context, data []byte) error {
	return c.h.SendResultFor(ctx, c.sessionID, c.cmdID, pb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_STDOUT, data, 0)
}

func (c commandSender) SendExit(ctx context.Context, exitCode int32) error {
	return c.h.SendResultFor(ctx, c.sessionID, c.cmdID, pb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_EXIT, nil, exitCode)
}

func (c commandSender) SendError(ctx context.Context, errMsg string) error {
	return c.h.SendResultFor(ctx, c.sessionID, c.cmdID, pb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR, []byte(errMsg), 0)
}

func (c commandSender) SendImage(ctx context.Context, png []byte) error {
	return c.h.SendResultFor(ctx, c.sessionID, c.cmdID, pb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_IMAGE, png, 0)
}

type sessionSandbox struct {
	sessionID string
	rootPath  string              // host session dir; empty when containerized
	container agentCommandSandbox // non-nil: commands run in a sandbox container
}

// sessionSandboxOf names where a session's commands run, creating nothing.
func sessionSandboxOf(workspaceRoot, sessionID string, container agentCommandSandbox) *sessionSandbox {
	if container != nil {
		// The container is created lazily on the first command; no host dir,
		// so nothing of the session ever lands on the worker's filesystem.
		return &sessionSandbox{sessionID: sessionID, container: container}
	}
	return &sessionSandbox{sessionID: sessionID, rootPath: filepath.Join(workspaceRoot, sessionID)}
}

func newSessionSandbox(workspaceRoot, sessionID string, container agentCommandSandbox) (*sessionSandbox, error) {
	s := sessionSandboxOf(workspaceRoot, sessionID, container)
	if s.container == nil {
		// 0700: other sessions' commands run as the same OS user on this path.
		if err := os.MkdirAll(s.rootPath, 0o700); err != nil {
			return nil, fmt.Errorf("failed to create session directory: %w", err)
		}
	}
	return s, nil
}

// validSessionID reports whether id can name a session: it is one plain path
// element, since it becomes a directory under the workspace root. Both
// separators are refused on every OS.
func validSessionID(id string) bool {
	return id != "." && filepath.IsLocal(id) && !strings.ContainsAny(id, `/\`)
}

func (s *sessionSandbox) resolvePath(path string) (string, error) {
	if path == "" {
		return s.rootPath, nil
	}

	resolved := filepath.Clean(path)
	if !filepath.IsAbs(resolved) {
		resolved = filepath.Join(s.rootPath, resolved)
	}

	absResolved, err := filepath.Abs(resolved)
	if err != nil {
		return "", fmt.Errorf("failed to resolve absolute path: %w", err)
	}

	absRoot, err := filepath.Abs(s.rootPath)
	if err != nil {
		return "", fmt.Errorf("failed to resolve root path: %w", err)
	}

	if absResolved == absRoot {
		return absResolved, nil
	}

	if len(absResolved) <= len(absRoot) || absResolved[:len(absRoot)] != absRoot || absResolved[len(absRoot)] != filepath.Separator {
		return "", fmt.Errorf("path %q is outside session directory", path)
	}

	return absResolved, nil
}

func (s *sessionSandbox) close() error {
	if s.container != nil {
		// Detached: at shutdown the worker's ctx is already cancelled here, and a
		// leaked sandbox would keep the session's files and processes alive.
		cctx, cancel := newDetachedCleanupContext()
		defer cancel()
		return s.container.Close(cctx, s.sessionID)
	}
	return os.RemoveAll(s.rootPath)
}

// startRemoteExecuteHandler serves the remote execute stream. cmdSandbox nil
// runs agent commands on the host; non-nil runs them through it (see
// selectCommandSandbox). proxy (nil = direct egress) only applies to host
// commands: the sandbox cannot reach the egress listener. browser nil refuses
// browser calls.
func startRemoteExecuteHandler(ctx context.Context, grpcClient *grpcclient.Client, workspaceRoot string, toolPath string, cmdSandbox agentCommandSandbox, proxy *agentProxy, browser browserCaller, events chan<- TuiEvent, runTool func(sessionID string, run *pb.ToolRun, send toolResultSender), cancelTool func(sessionID string) bool) {
	log := NewTuiLogger(events, "RemoteExec")
	commands := newCommandRunner(remoteCommandSlots, workspaceRoot, toolPath, cmdSandbox, proxy, events)
	defer commands.stop()

	var backoff streamBackoff
	for wait := time.Duration(0); ; {
		select {
		case <-ctx.Done():
			log.Info("Remote execute handler shutting down")
			return
		case <-time.After(wait):
		}

		log.Info("Subscribing to remote execute stream...")

		handler, err := grpcClient.RemoteExecuteSubscribe(ctx)
		if err != nil {
			wait = backoff.next(0)
			log.ErrorE(fmt.Sprintf("Failed to subscribe, retrying in %s", wait.Round(time.Millisecond)), err)
			continue
		}
		openedAt := time.Now()

		log.Success("Remote execute stream connected (worker: %s)", grpcClient.WorkerID())

		for {
			resp, err := handler.Next(ctx)
			if err != nil {
				log.ErrorE("Remote execute event error, reconnecting", err)
				break
			}

			if resp == nil {
				log.Info("Remote execute stream closed, reconnecting")
				break
			}

			switch resp.Type {
			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_CONNECTED:
				// Stream-level handshake from core. Core sends CONNECTED once at
				// subscribe time with empty session/command ids — no session
				// exists yet, so log the worker id instead (already known here).
				log.Success("Remote execute handshake confirmed (worker: %s)", grpcClient.WorkerID())

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_COMMAND:
				sessionID := resp.SessionId
				command := resp.Command

				if sessionID == "" || command == "" {
					log.Warning("Empty session or command field")
					_ = handler.SendError(ctx, "empty session or command")
					continue
				}

				if !validSessionID(sessionID) {
					log.Warning("Refused a command with an invalid session id: %q", sessionID)
					_ = handler.SendErrorFor(ctx, sessionID, resp.Id, resp.WorkerId, "invalid session id")
					continue
				}

				// Refused before any session dir or sandbox slot is taken.
				if isBrowserLine(command) {
					_ = handler.SendErrorFor(ctx, sessionID, resp.Id, resp.WorkerId, browserLineRefusal)
					continue
				}

				send := commandSender{h: handler, sessionID: sessionID, cmdID: resp.Id}
				commands.start(ctx, send, sessionID, command, resp.GetInterceptTls())

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_RUN_TOOL:
				run := resp.GetToolRun()
				sessionID, cmdID := resp.SessionId, resp.Id
				if sessionID == "" || run == nil {
					log.Warning("Agent tool run event without a session or tool")
					continue
				}
				log.Info("Agent tool run received: %s -> %s", run.GetTool(), run.GetTarget())
				h := handler
				runTool(sessionID, run, func(t pb.RemoteExecuteResultEventType, data []byte, exitCode int32) error {
					// Detached: the result must reach core even if this stream reconnects.
					sendCtx, cancel := newDetachedCleanupContext()
					defer cancel()
					return h.SendResultFor(sendCtx, sessionID, cmdID, t, data, exitCode)
				})

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_CANCEL_TOOL:
				if cancelTool(resp.SessionId) {
					log.Info("Agent tool run cancelled: %s", resp.SessionId)
				}
				if commands.running.cancel(resp.SessionId) {
					log.Info("Agent command cancelled: %s", resp.SessionId)
				}

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CALL:
				startBrowserCall(ctx, handler, resp, browser)

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CLOSE:
				if browser != nil && resp.GetBrowserSession() != "" {
					browser.Close(resp.GetBrowserWorkspaceId(), resp.GetBrowserSession())
				}

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_PING:
				// Keepalive only: core sends it so proxies do not cut the idle stream.

			default:
				log.Warning("Unknown remote execute event type: %v", resp.Type)
			}
		}

		wait = backoff.next(time.Since(openedAt))
	}
}

// remoteCommandSlots is how many agent commands run at once.
const remoteCommandSlots = 16

// Vars (not const) so tests can shrink them.
var (
	// agentCommandTimeout bounds one agent command. Core stops waiting for a
	// command after 60s and cancels it; this holds when that cancel is lost.
	agentCommandTimeout = 90 * time.Second
	// outputGrace is how long a killed host command's output stays open. A
	// process that left the command's group survives the kill and would hold
	// it, and with it the slot, for as long as it likes.
	outputGrace = 2 * time.Second
)

// commandRunner runs the agents' shell commands. It outlives the stream: a
// reconnect must neither kill a running command nor take away its session.
type commandRunner struct {
	workspaceRoot string
	toolPath      string
	sandbox       agentCommandSandbox // nil = on the host
	proxy         *agentProxy
	events        chan<- TuiEvent
	log           *TuiLogger
	slots         chan struct{}
	sessions      *sandboxSessions
	running       *agentToolRuns
}

func newCommandRunner(slots int, workspaceRoot, toolPath string, sandbox agentCommandSandbox, proxy *agentProxy, events chan<- TuiEvent) *commandRunner {
	r := &commandRunner{
		workspaceRoot: workspaceRoot,
		toolPath:      toolPath,
		sandbox:       sandbox,
		proxy:         proxy,
		events:        events,
		log:           NewTuiLogger(events, "RemoteExec"),
		slots:         make(chan struct{}, slots),
		running:       newAgentToolRuns(),
	}
	limit := maxLiveSandboxes
	if sandbox == nil {
		limit = math.MaxInt // an idle host session is only a directory
	}
	r.sessions = newSandboxSessions(sandboxIdleTTL, limit, r.closeSession)
	return r
}

func (r *commandRunner) closeSession(sessionID string) {
	if err := sessionSandboxOf(r.workspaceRoot, sessionID, r.sandbox).close(); err != nil {
		r.log.ErrorE("Failed to cleanup session sandbox", err)
	} else {
		r.log.Info("Cleaned up session sandbox: %s", sessionID)
	}
	Emit(r.events, TuiEvent{Type: EventSessionClosed, SessionID: sessionID})
}

// stop waits for the running commands, whose context the caller has
// cancelled, and then removes every session: a directory must not go while a
// command still runs in it.
func (r *commandRunner) stop() {
	r.running.stopAndWait()
	r.sessions.closeAll()
}

// start runs one command in the background, or reports why it cannot.
func (r *commandRunner) start(ctx context.Context, send remoteResultSender, sessionID, command string, intercept bool) {
	select {
	case r.slots <- struct{}{}:
	default:
		r.log.Warning("remote exec concurrency limit reached")
		_ = send.SendError(ctx, "server busy")
		return
	}
	freeSlot := func() { <-r.slots }

	ok, isNew := r.sessions.begin(sessionID)
	if !ok {
		freeSlot()
		r.log.Warning("agent sandbox limit reached (%d live)", maxLiveSandboxes)
		_ = send.SendError(ctx, "too many active agent sandboxes on this worker, try again shortly")
		return
	}
	sb, err := newSessionSandbox(r.workspaceRoot, sessionID, r.sandbox)
	if err != nil {
		r.sessions.end(sessionID)
		freeSlot()
		r.log.ErrorE("Failed to create session sandbox", err)
		_ = send.SendError(ctx, fmt.Sprintf("failed to create session workspace: %v", err))
		return
	}
	runCtx, done, ok := r.running.start(ctx, sessionID)
	if !ok { // the worker is stopping
		r.sessions.end(sessionID)
		freeSlot()
		return
	}
	if isNew {
		where := sb.rootPath
		if sb.container != nil {
			where = "isolated container"
		}
		r.log.Info("Session sandbox: %s -> %s", sessionID, where)
		Emit(r.events, TuiEvent{Type: EventSessionCreated, SessionID: sessionID, SessionActive: true})
	}
	Emit(r.events, TuiEvent{Type: EventSessionCommand, SessionID: sessionID, SessionCommand: command})

	ended := sync.OnceFunc(func() {
		r.sessions.end(sessionID)
		freeSlot()
	})
	go func() {
		defer done()
		defer ended()
		executeRemoteCommand(runCtx, send, sessionID, command, sb, r.events, r.toolPath, r.proxy, intercept, ended)
	}()
}

// browserCaller runs agent browser calls (browserMCP).
type browserCaller interface {
	Call(ctx context.Context, workspace string, ownWorker bool, key, image string, body []byte, liveView bool) ([]byte, []byte, error)
	Close(workspace, key string)
}

// browserResultSender is what a browser call reports its result through.
type browserResultSender interface {
	remoteResultSender
	SendImage(ctx context.Context, png []byte) error
}

// startBrowserCall runs one BROWSER_CALL in its own goroutine, never in a
// shell command's slot. The browser bounds its own calls (browserCallSlots
// running, browserMaxCallsPerSession per session, the session caps), and a
// call over a bound returns at once, so the goroutines stay bounded too.
func startBrowserCall(ctx context.Context, handler *grpcclient.RemoteExecuteHandler, resp *pb.RemoteExecuteSubscribeResponse, browser browserCaller) {
	sessionID, cmdID, workerID := resp.SessionId, resp.Id, resp.WorkerId
	key := resp.GetBrowserSession()
	switch {
	case browser == nil:
		_ = handler.SendErrorFor(ctx, sessionID, cmdID, workerID, "this worker cannot run the agent browser (it needs node mode with Docker, the egress proxy and an internal connector network)")
		return
	case key == "" || len(resp.GetBrowserRequest()) == 0:
		_ = handler.SendErrorFor(ctx, sessionID, cmdID, workerID, "browser call without a session or request")
		return
	}
	send := commandSender{h: handler, sessionID: sessionID, cmdID: cmdID}
	image, body, liveView := resp.GetBrowserImage(), resp.GetBrowserRequest(), resp.GetBrowserLiveView()
	workspace := resp.GetBrowserWorkspaceId()
	go runBrowserCall(ctx, send, browser, workspace, resp.GetBrowserWorkspaceWorker(), key, image, body, liveView)
}

// runBrowserCall reports a call as STDOUT (the JSON-RPC response), IMAGE
// (the live view, if any) and EXIT 0, or as one ERROR.
func runBrowserCall(ctx context.Context, send browserResultSender, browser browserCaller, workspace string, ownWorker bool, key, image string, body []byte, liveView bool) {
	resp, png, err := browser.Call(ctx, workspace, ownWorker, key, image, body, liveView)
	if err != nil {
		_ = send.SendError(ctx, err.Error())
		return
	}
	if err := send.SendStdout(ctx, resp); err != nil {
		return
	}
	if len(png) > 0 {
		_ = send.SendImage(ctx, png)
	}
	_ = send.SendExit(ctx, 0)
}

// browserLineRefusal answers a COMMAND in the old "browser ..." form: an old
// core (or a model repeating it) gets a pointer to the tools, not a shell.
const browserLineRefusal = "browser is not a shell command: the agent browser is the browser_* tools now"

// isBrowserLine reports a command in the old "browser ..." form.
func isBrowserLine(command string) bool {
	return command == "browser" || strings.HasPrefix(command, "browser ")
}

// executeRemoteCommand runs one command and reports its output and result. It
// calls ended once the command is over and before the result is sent: core may
// answer a result with the next command before the send returns.
func executeRemoteCommand(ctx context.Context, handler remoteResultSender, sessionID, command string, sandbox *sessionSandbox, events chan<- TuiEvent, toolPath string, proxy *agentProxy, intercept bool, ended func()) {
	log := NewTuiLogger(events, "RemoteExec")
	if events == nil {
		log.Info("Executing in session %s", sessionID)
	} else {
		log.Info("Executing in session %s: %s", sessionID, command)
	}

	if sandbox.container != nil {
		executeSandboxedCommand(ctx, handler, sessionID, command, sandbox.container, events, ended)
		return
	}

	cmdCtx, cancel := context.WithTimeout(ctx, agentCommandTimeout)
	defer cancel()
	// On a line of its own, so that the shell runs it before it parses the
	// command: syntax errors reach the agent too.
	wrappedCmd := "exec 2>&1\n" + command
	cmd := exec.CommandContext(cmdCtx, "sh", "-c", wrappedCmd)
	cmd.Dir = sandbox.rootPath
	cmd.SysProcAttr = newSysProcAttr()
	env, runID, release := proxy.commandEnv(toolPath, sessionID, intercept, log)
	defer release()
	cmd.Env = env

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		ended()
		log.ErrorE("Failed to create stdout pipe", err)
		_ = handler.SendError(ctx, fmt.Sprintf("stdout pipe failed: %v", err))
		return
	}
	// Runs when cmdCtx ends, also while the read below waits for a child that
	// kept the output of an ended shell. cmd.WaitDelay would not cover that:
	// it starts with Wait.
	cmd.Cancel = func() error {
		time.AfterFunc(outputGrace, func() { _ = stdoutPipe.Close() })
		return killCommand(cmd.Process)
	}

	if err := cmd.Start(); err != nil {
		ended()
		log.ErrorE("Failed to start command", err)
		_ = handler.SendError(ctx, fmt.Sprintf("command start failed: %v", err))
		return
	}

	startedAt := time.Now()
	outputSize, streamErr := streamCommandOutput(ctx, handler, sessionID, stdoutPipe, events)
	if streamErr != nil {
		_ = killCommand(cmd.Process)
	}
	waitErr := cmd.Wait()
	ended()
	// Before EXIT is reported: background children that outlive the shell
	// must not keep egress under this command's identity.
	release()
	proxy.flush(runID)

	exitCode := int32(0)
	if err := errors.Join(streamErr, waitErr); err != nil {
		var exitErr *exec.ExitError
		switch {
		case cmdCtx.Err() != nil && ctx.Err() == nil:
			err = fmt.Errorf("timed out after %s", agentCommandTimeout)
		case streamErr == nil && errors.As(waitErr, &exitErr):
			err = nil
			exitCode = int32(exitErr.ExitCode())
		}
		if err != nil {
			logCommandEnd(events, sessionID, command, startedAt, outputSize, 0, err)
			_ = handler.SendError(ctx, fmt.Sprintf("command failed: %v", err))
			return
		}
	}

	logCommandEnd(events, sessionID, command, startedAt, outputSize, exitCode, nil)
	_ = handler.SendExit(ctx, exitCode)
}

// logCommandEnd logs how a command ended. Only the TUI shows its text: a
// command can hold credentials, and a headless log is kept and shipped.
func logCommandEnd(events chan<- TuiEvent, sessionID, command string, startedAt time.Time, outputSize int, exitCode int32, err error) {
	log := NewTuiLogger(events, "RemoteExec")
	if events == nil {
		result := fmt.Sprintf("exit code %d", exitCode)
		if err != nil {
			result = err.Error()
		}
		log.Info("Command in session %s ended after %s with %d bytes of output: %s", sessionID, time.Since(startedAt).Round(time.Millisecond), outputSize, result)
		return
	}
	switch {
	case err != nil:
		log.ErrorE("Command failed: "+command, err)
	case exitCode != 0:
		log.Warning("Command failed (code %d): %s", exitCode, command)
	default:
		log.Success("Command completed: %s", command)
	}
}

// streamCommandOutput sends a command's output until its end, a read error or
// a chunk that could not be sent, and returns how much it read.
func streamCommandOutput(ctx context.Context, handler remoteResultSender, sessionID string, output io.Reader, events chan<- TuiEvent) (size int, err error) {
	buf := make([]byte, 32*1024)
	for {
		n, readErr := output.Read(buf)
		size += n
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			if err := handler.SendStdout(ctx, chunk); err != nil {
				return size, fmt.Errorf("stream output: %w", err)
			}
			Emit(events, TuiEvent{
				Type:          EventSessionOutput,
				SessionID:     sessionID,
				SessionOutput: string(chunk),
				SessionStream: "stdout",
			})
		}
		if readErr == io.EOF {
			return size, nil
		}
		if readErr != nil {
			return size, fmt.Errorf("read output: %w", readErr)
		}
	}
}

// executeSandboxedCommand runs one agent command in the session's sandbox
// container and reports it through the same result path as the host exec:
// stdout chunks, then EXIT with the real exit code. Any sandbox failure
// (engine down, create/exec error, cancellation) is an ERROR result — never a
// retry on the host.
func executeSandboxedCommand(ctx context.Context, handler remoteResultSender, sessionID, command string, sb agentCommandSandbox, events chan<- TuiEvent, ended func()) {
	startedAt := time.Now()
	outputSize := 0

	// On timeout the sandbox removes the session container, which stops the
	// command; the session's next command gets a fresh one
	cmdCtx, cancel := context.WithTimeout(ctx, agentCommandTimeout)
	defer cancel()
	exitCode, err := sb.Exec(cmdCtx, sessionID, command, func(chunk []byte) error {
		outputSize += len(chunk)
		if sendErr := handler.SendStdout(ctx, chunk); sendErr != nil {
			return fmt.Errorf("stream output: %w", sendErr)
		}
		Emit(events, TuiEvent{
			Type:          EventSessionOutput,
			SessionID:     sessionID,
			SessionOutput: string(chunk),
			SessionStream: "stdout",
		})
		return nil
	})
	ended()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			err = fmt.Errorf("timed out after %s", agentCommandTimeout)
		}
		logCommandEnd(events, sessionID, command, startedAt, outputSize, 0, err)
		_ = handler.SendError(ctx, fmt.Sprintf("sandboxed command failed: %v", err))
		return
	}

	logCommandEnd(events, sessionID, command, startedAt, outputSize, int32(exitCode), nil)
	_ = handler.SendExit(ctx, int32(exitCode))
}

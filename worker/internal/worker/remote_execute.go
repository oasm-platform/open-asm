package worker

import (
	"context"
	"errors"
	"fmt"
	"io"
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
	mu        sync.Mutex
}

func newSessionSandbox(workspaceRoot, sessionID string, container agentCommandSandbox) (*sessionSandbox, error) {
	if container != nil {
		// The container is created lazily on the first command; no host dir,
		// so nothing of the session ever lands on the worker's filesystem.
		return &sessionSandbox{sessionID: sessionID, container: container}, nil
	}

	sessionDir := filepath.Join(workspaceRoot, sessionID)

	// 0700: other sessions' commands run as the same OS user on this path.
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		return nil, fmt.Errorf("failed to create session directory: %w", err)
	}

	return &sessionSandbox{
		sessionID: sessionID,
		rootPath:  sessionDir,
	}, nil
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
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.container != nil {
		// Detached: the stream ctx is usually already cancelled here, and a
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
	remoteSem := make(chan struct{}, 16)
	browserCallSem := make(chan struct{}, browserCallSlots)

	// Sandboxed sessions live across stream reconnects and end on idle (see
	// sandboxSessions); host sessions stay per stream, as before.
	var sbSessions *sandboxSessions
	if cmdSandbox != nil {
		sbSessions = newSandboxSessions(sandboxIdleTTL, maxLiveSandboxes, func(sessionID string) {
			cctx, cancel := newDetachedCleanupContext()
			defer cancel()
			if err := cmdSandbox.Close(cctx, sessionID); err != nil {
				log.ErrorE("Failed to remove session sandbox", err)
			} else {
				log.Info("Cleaned up session sandbox: %s", sessionID)
			}
			Emit(events, TuiEvent{Type: EventSessionClosed, SessionID: sessionID})
		})
		defer sbSessions.closeAll()
	}

	for {
		select {
		case <-ctx.Done():
			log.Info("Remote execute handler shutting down")
			return
		default:
		}

		log.Info("Subscribing to remote execute stream...")

		handler, err := grpcClient.RemoteExecuteSubscribe(ctx)
		if err != nil {
			log.ErrorE("Failed to subscribe, retrying in 5s", err)

			timer := time.NewTimer(5 * time.Second)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				continue
			}
		}

		log.Success("Remote execute stream connected (worker: %s)", grpcClient.WorkerID())

		activeSessions := make(map[string]*sessionSandbox)
		var sessionsMu sync.Mutex

		getOrCreateSandbox := func(sessionID string) (*sessionSandbox, error) {
			sessionsMu.Lock()
			defer sessionsMu.Unlock()

			if sb, ok := activeSessions[sessionID]; ok {
				return sb, nil
			}

			sb, err := newSessionSandbox(workspaceRoot, sessionID, cmdSandbox)
			if err != nil {
				return nil, err
			}

			activeSessions[sessionID] = sb
			if sb.container != nil {
				log.Info("Session sandbox: %s -> isolated container", sessionID)
			} else {
				log.Info("Session sandbox: %s -> %s", sessionID, sb.rootPath)
			}

			Emit(events, TuiEvent{
				Type:          EventSessionCreated,
				SessionID:     sessionID,
				SessionActive: true,
			})

			return sb, nil
		}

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

				// Refused before any session dir or sandbox slot is taken.
				if isBrowserLine(command) {
					_ = handler.SendErrorFor(ctx, sessionID, resp.Id, resp.WorkerId, browserLineRefusal)
					continue
				}

				if sbSessions != nil {
					startSandboxedCommand(ctx, handler, resp, sbSessions, cmdSandbox, remoteSem, events, toolPath)
					continue
				}

				sb, err := getOrCreateSandbox(sessionID)
				if err != nil {
					log.ErrorE("Failed to create session sandbox", err)
					_ = handler.SendError(ctx, fmt.Sprintf("failed to create session workspace: %v", err))
					continue
				}

				Emit(events, TuiEvent{
					Type:           EventSessionCommand,
					SessionID:      sessionID,
					SessionCommand: loggableCommand(command),
				})

				// Capture ids at command-receive time to avoid misattribution if
				// Next() overwrites handler ids before the goroutine sends.
				cmdID := resp.Id
				cmdWorkerID := resp.WorkerId
				intercept := resp.GetInterceptTls()
				send := commandSender{h: handler, sessionID: sessionID, cmdID: cmdID}
				select {
				case remoteSem <- struct{}{}:
					go func() {
						defer func() { <-remoteSem }()
						executeRemoteCommand(ctx, send, sessionID, command, sb, events, toolPath, proxy, intercept)
					}()
				default:
					log.Warning("remote exec concurrency limit reached")
					_ = handler.SendErrorFor(ctx, sessionID, cmdID, cmdWorkerID, "server busy")
				}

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

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CALL:
				startBrowserCall(ctx, handler, resp, browser, browserCallSem, log)

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_BROWSER_CLOSE:
				if browser != nil && resp.GetBrowserSession() != "" {
					browser.Close(resp.GetBrowserSession())
				}

			case pb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_PING:
				// Keepalive only: core sends it so proxies do not cut the idle stream.

			default:
				log.Warning("Unknown remote execute event type: %v", resp.Type)
			}
		}

		sessionsMu.Lock()
		for sessionID, sb := range activeSessions {
			if sb != nil {
				if err := sb.close(); err != nil {
					log.ErrorE("Failed to cleanup session sandbox", err)
				} else {
					log.Info("Cleaned up session sandbox: %s", sessionID)
				}
			}

			Emit(events, TuiEvent{
				Type:      EventSessionClosed,
				SessionID: sessionID,
			})

			delete(activeSessions, sessionID)
		}
		sessionsMu.Unlock()
	}
}

// startSandboxedCommand runs one COMMAND event in its session's sandbox,
// tracked by sbSessions so the container is removed once the session idles.
func startSandboxedCommand(ctx context.Context, handler *grpcclient.RemoteExecuteHandler, resp *pb.RemoteExecuteSubscribeResponse, sbSessions *sandboxSessions, cmdSandbox agentCommandSandbox, remoteSem chan struct{}, events chan<- TuiEvent, toolPath string) {
	log := NewTuiLogger(events, "RemoteExec")
	sessionID, command := resp.SessionId, resp.Command
	// Captured now: Next() overwrites handler ids before the goroutine sends
	cmdID, cmdWorkerID := resp.Id, resp.WorkerId

	ok, isNew := sbSessions.begin(sessionID)
	if !ok {
		log.Warning("agent sandbox limit reached (%d live)", maxLiveSandboxes)
		_ = handler.SendErrorFor(ctx, sessionID, cmdID, cmdWorkerID, "too many active agent sandboxes on this worker, try again shortly")
		return
	}
	if isNew {
		log.Info("Session sandbox: %s -> isolated container", sessionID)
		Emit(events, TuiEvent{Type: EventSessionCreated, SessionID: sessionID, SessionActive: true})
	}
	Emit(events, TuiEvent{Type: EventSessionCommand, SessionID: sessionID, SessionCommand: loggableCommand(command)})

	sb := &sessionSandbox{sessionID: sessionID, container: cmdSandbox}
	send := commandSender{h: handler, sessionID: sessionID, cmdID: cmdID}
	select {
	case remoteSem <- struct{}{}:
		go func() {
			defer func() { <-remoteSem }()
			defer sbSessions.end(sessionID)
			executeRemoteCommand(ctx, send, sessionID, command, sb, events, toolPath, nil, false)
		}()
	default:
		sbSessions.end(sessionID)
		log.Warning("remote exec concurrency limit reached")
		_ = handler.SendErrorFor(ctx, sessionID, cmdID, cmdWorkerID, "server busy")
	}
}

// browserCallSlots bounds browser calls in flight (running or queued on a
// session's lock). They have their own slots so they never take the ones
// shell commands run on.
const browserCallSlots = 16

// browserCaller runs agent browser calls (browserMCP).
type browserCaller interface {
	Call(ctx context.Context, workspace, key, image string, body []byte, liveView bool) ([]byte, []byte, error)
	Close(key string)
}

// browserResultSender is what a browser call reports its result through.
type browserResultSender interface {
	remoteResultSender
	SendImage(ctx context.Context, png []byte) error
}

// startBrowserCall runs one BROWSER_CALL in its own goroutine, holding a
// browser call slot (browserCallSlots), never a shell command's.
func startBrowserCall(ctx context.Context, handler *grpcclient.RemoteExecuteHandler, resp *pb.RemoteExecuteSubscribeResponse, browser browserCaller, browserCallSem chan struct{}, log *TuiLogger) {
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
	select {
	case browserCallSem <- struct{}{}:
		go func() {
			defer func() { <-browserCallSem }()
			runBrowserCall(ctx, send, browser, workspace, key, image, body, liveView)
		}()
	default:
		log.Warning("browser call concurrency limit reached")
		_ = handler.SendErrorFor(ctx, sessionID, cmdID, workerID, "server busy")
	}
}

// runBrowserCall reports a call as STDOUT (the JSON-RPC response), IMAGE
// (the live view, if any) and EXIT 0, or as one ERROR.
func runBrowserCall(ctx context.Context, send browserResultSender, browser browserCaller, workspace, key, image string, body []byte, liveView bool) {
	resp, png, err := browser.Call(ctx, workspace, key, image, body, liveView)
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

// loggableCommand drops an old browser line's arguments, which may hold
// credentials ("browser fill ..."), before it reaches logs or the TUI.
func loggableCommand(command string) string {
	if isBrowserLine(command) {
		return "browser"
	}
	return command
}

func executeRemoteCommand(ctx context.Context, handler remoteResultSender, sessionID, command string, sandbox *sessionSandbox, events chan<- TuiEvent, toolPath string, proxy *agentProxy, intercept bool) {
	log := NewTuiLogger(events, "RemoteExec")
	log.Info("Executing in session %s: %s", sessionID, loggableCommand(command))

	if sandbox.container != nil {
		executeSandboxedCommand(ctx, handler, sessionID, command, sandbox.container, events)
		return
	}

	wrappedCmd := fmt.Sprintf("(%s) 2>&1", command)
	cmd := exec.CommandContext(ctx, "sh", "-c", wrappedCmd)
	cmd.Dir = sandbox.rootPath
	cmd.SysProcAttr = newSysProcAttr()
	env, runID, release := proxy.commandEnv(toolPath, sessionID, intercept, log)
	defer release()
	cmd.Env = env

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		log.ErrorE("Failed to create stdout pipe", err)
		_ = handler.SendError(ctx, fmt.Sprintf("stdout pipe failed: %v", err))
		return
	}

	if err := cmd.Start(); err != nil {
		log.ErrorE("Failed to start command", err)
		_ = handler.SendError(ctx, fmt.Sprintf("command start failed: %v", err))
		return
	}

	buf := make([]byte, 32*1024)
	for {
		n, readErr := stdoutPipe.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			if sendErr := handler.SendStdout(ctx, chunk); sendErr != nil {
				log.ErrorE("Failed to stream output", sendErr)
				return
			}
			Emit(events, TuiEvent{
				Type:          EventSessionOutput,
				SessionID:     sessionID,
				SessionOutput: string(chunk),
				SessionStream: "stdout",
			})
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			log.ErrorE("Error reading from pipe", readErr)
			break
		}
	}

	exitCode := int32(0)
	waitErr := cmd.Wait()
	// Before EXIT is reported: background children that outlive the shell
	// must not keep egress under this command's identity.
	release()
	proxy.flush(runID)
	if waitErr != nil {
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			exitCode = int32(exitErr.ExitCode())
			log.Warning("Command failed (code %d): %s", exitCode, command)
		} else {
			log.ErrorE(fmt.Sprintf("Command failed: %s", command), waitErr)
			_ = handler.SendError(ctx, fmt.Sprintf("command execution failed: %v", waitErr))
			_ = handler.SendExit(ctx, 1)
			return
		}
	} else {
		log.Success("Command completed: %s", command)
	}

	_ = handler.SendExit(ctx, exitCode)
}

// executeSandboxedCommand runs one agent command in the session's sandbox
// container and reports it through the same result path as the host exec:
// stdout chunks, then EXIT with the real exit code. Any sandbox failure
// (engine down, create/exec error, cancellation) is an ERROR result — never a
// retry on the host.
func executeSandboxedCommand(ctx context.Context, handler remoteResultSender, sessionID, command string, sb agentCommandSandbox, events chan<- TuiEvent) {
	log := NewTuiLogger(events, "RemoteExec")

	// On timeout the sandbox removes the session container, which stops the
	// command; the session's next command gets a fresh one
	cmdCtx, cancel := context.WithTimeout(ctx, sandboxCommandTimeout)
	defer cancel()
	exitCode, err := sb.Exec(cmdCtx, sessionID, command, func(chunk []byte) error {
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
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			err = fmt.Errorf("timed out after %s", sandboxCommandTimeout)
		}
		log.ErrorE(fmt.Sprintf("Sandboxed command failed: %s", command), err)
		_ = handler.SendError(ctx, fmt.Sprintf("sandboxed command failed: %v", err))
		return
	}

	if exitCode != 0 {
		log.Warning("Command failed (code %d): %s", exitCode, command)
	} else {
		log.Success("Command completed: %s", command)
	}
	_ = handler.SendExit(ctx, int32(exitCode))
}

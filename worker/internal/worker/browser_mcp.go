package worker

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

const (
	// browserMaxSessions caps live agent browsers per worker. Over it a new
	// one is refused: another conversation's browser is never evicted.
	browserMaxSessions = 8
	// browserMaxSessionsPerWorkspace keeps one workspace from taking every
	// browser of a shared worker. Calls from an older core carry no
	// workspace and share the "" bucket.
	browserMaxSessionsPerWorkspace = 4
	// browserMaxCallsPerSession is one running call plus two waiting for the
	// session (Obscura has one page state); more are refused at once.
	browserMaxCallsPerSession = 3
	// browserCallSlots bounds calls running at once on the worker. A call
	// takes its slot only once it holds its session, so calls queued on one
	// browser never take the slots another browser needs.
	browserCallSlots = 16
	browserIdleTTL   = 10 * time.Minute
	// browserCallDeadline bounds one call from receipt: container start,
	// readiness, the call and the live view. Core waits 60 s.
	browserCallDeadline = 55 * time.Second
	// browserLiveViewMin is the time a live view needs left in the call's
	// budget; it is also the most a live view may take.
	browserLiveViewMin  = 5 * time.Second
	browserReadyTimeout = 10 * time.Second
	// browserSubmitTimeout bounds a container start that outlives its call
	// (Create may pull the image).
	browserSubmitTimeout = 2 * time.Minute
	browserReadyPoll     = 100 * time.Millisecond
	browserMaxResponse   = 16 << 20
	// browserMCPPort is where "obscura mcp --http" listens in the container.
	// Must match mcpPort in the connector (oasm-connectors obscura/session.go).
	browserMCPPort       = 3000
	browserSessionCPU    = "1"
	browserSessionMemory = "1Gi"
	browserSessionLabel  = "oasm.browser-session"
	// The connector image reads it; empty ALL_PROXY would run Obscura direct,
	// so the runtime always sets it (ProxyEnv) and refuses a container it
	// cannot confine to the egress proxy.
	browserProxyEnv = "ALL_PROXY"
)

// Model-readable failures, sent verbatim as the call's ERROR result.
var (
	errBrowserLimit          = fmt.Errorf("the worker's browser limit (%d) is reached; call browser_close on a browser you no longer need, or retry later", browserMaxSessions)
	errBrowserWorkspaceLimit = fmt.Errorf("this workspace already has %d browsers open on this worker; close one with browser_close or wait for one to finish", browserMaxSessionsPerWorkspace)
	errBrowserTimeout        = errors.New("timed out; the page state is unknown — take a snapshot before retrying")
	errBrowserPulling        = errors.New("browser image is downloading, retry in a minute")
	errBrowserEnded          = errors.New("browser session ended")
	errBrowserStopped        = errors.New("the worker is shutting down")
	// Same words as core's own cap on the result, so the model reads one text.
	errBrowserTooBig  = errors.New("the browser response was too large (over 16 MiB); ask for less, e.g. a smaller snapshot")
	errBrowserUnready = errors.New("the browser did not start in time")
	errBrowserQueued  = errors.New("too many browser actions are queued on this browser; wait for the previous ones to finish and retry")
	errBrowserBusy    = errors.New("server busy")
	// A session of another workspace: as generic as core's own fallback, so
	// the caller learns nothing about it.
	errBrowserForeign = errors.New("the browser call failed on the worker")
)

// browserClock is time as the session manager sees it; tests replace it.
type browserClock interface {
	Now() time.Time
	AfterFunc(d time.Duration, f func()) browserTimer
}

type browserTimer interface{ Stop() bool }

type realBrowserClock struct{}

func (realBrowserClock) Now() time.Time { return time.Now() }

func (realBrowserClock) AfterFunc(d time.Duration, f func()) browserTimer {
	return time.AfterFunc(d, f)
}

// browserExecutor is the part of execution.Manager a session uses.
type browserExecutor interface {
	Submit(ctx context.Context, spec execution.JobSpec) (string, error)
	Inspect(ctx context.Context, id string) (runtime.InspectResult, error)
	Cancel(ctx context.Context, id string) error
}

// browserMCP runs each agent browser as its own Obscura MCP container
// (connector image, OASM_OBSCURA_MODE=session) and forwards core's JSON-RPC
// messages to it. A container is an exclusive, no-connector agent-lane
// execution: its own egress token, never pooled, outside the connector node
// budget. A killed worker's containers carry its oasm.worker_id, so the
// startup orphan reconcile removes them.
type browserMCP struct {
	exec    browserExecutor
	ownerID func() string // read per session: Join may mint the identity late
	// publicOnly keeps sessions on public addresses (WORKER_AGENT_SANDBOX=true,
	// a worker meant to be shared). sharedPublicOnly does so only for sessions
	// of a workspace that does not own this worker (sandboxed by default).
	publicOnly       bool
	sharedPublicOnly bool
	// imagePresent (nil = assume present) and pullImage keep a cold pull
	// out of a call's budget: the call fails as retryable instead.
	imagePresent func(ctx context.Context, ref string) (bool, error)
	pullImage    func(ref string)
	clock        browserClock
	client       *http.Client
	port         int
	log          prePullLogger // nil-safe
	// callSlots holds one token per running call (browserCallSlots).
	callSlots chan struct{}

	mu       sync.Mutex
	sessions map[string]*browserSession
	stopped  bool
	removals sync.WaitGroup
}

type browserSession struct {
	key, tag string
	// workspace opened the session (or adopted it, see ownedByLocked): it
	// counts in that bucket, and only that workspace's calls and closes reach
	// it. Guarded by browserMCP.mu.
	workspace string
	// publicOnly keeps this session on public addresses.
	publicOnly bool
	// lock is held by the call using the session (one at a time: Obscura
	// has one page state) and by the removal of its container.
	lock chan struct{}
	// ctx ends with the session and aborts its in-flight request.
	ctx    context.Context
	cancel context.CancelFunc

	// Under lock.
	execID  string
	url     string
	token   string
	openErr error

	// Under browserMCP.mu.
	users   int
	opened  bool
	gone    bool
	idle    browserTimer
	idleGen int
}

func newBrowserMCP(exec browserExecutor, ownerID func() string, publicOnly bool) *browserMCP {
	return &browserMCP{
		exec:       exec,
		ownerID:    ownerID,
		publicOnly: publicOnly,
		clock:      realBrowserClock{},
		// The session is on the connector network; a proxy in the worker's
		// own environment must not reroute it.
		client:    &http.Client{Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 2, IdleConnTimeout: time.Minute}},
		port:      browserMCPPort,
		sessions:  map[string]*browserSession{},
		callSlots: make(chan struct{}, browserCallSlots),
	}
}

// browserSessionTag names a session in labels, JobID and logs: only a short
// hash of core's key leaves this process.
func browserSessionTag(key string) string {
	sum := sha256.Sum256([]byte(key))
	return "browser-" + hex.EncodeToString(sum[:6])
}

// Call forwards one JSON-RPC message to key's session, starting it from image
// first if needed, and returns the response body and, when liveView asks for
// it and time allows, a PNG of the page. A new session counts against the
// worker's cap and, unless ownWorker (this worker belongs to workspace, so
// nobody else shares it), against workspace's cap too.
func (b *browserMCP) Call(ctx context.Context, workspace string, ownWorker bool, key, image string, body []byte, liveView bool) ([]byte, []byte, error) {
	deadline := b.clock.Now().Add(browserCallDeadline)
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := b.clock.AfterFunc(browserCallDeadline, func() { cancel(errBrowserTimeout) })
	defer timer.Stop()

	resp, png, err := b.call(ctx, workspace, ownWorker, key, image, body, liveView, deadline)
	if err != nil && errors.Is(context.Cause(ctx), errBrowserTimeout) {
		return nil, nil, errBrowserTimeout
	}
	return resp, png, err
}

func (b *browserMCP) call(ctx context.Context, workspace string, ownWorker bool, key, image string, body []byte, liveView bool, deadline time.Time) ([]byte, []byte, error) {
	s, err := b.acquire(ctx, workspace, ownWorker, key, image)
	if err != nil {
		return nil, nil, err
	}
	defer b.release(s)
	select {
	case s.lock <- struct{}{}:
	case <-ctx.Done():
		return nil, nil, context.Cause(ctx)
	}
	defer func() { <-s.lock }()
	select {
	case b.callSlots <- struct{}{}:
	default:
		return nil, nil, errBrowserBusy
	}
	defer func() { <-b.callSlots }()
	if b.isGone(s) {
		if s.openErr != nil {
			return nil, nil, s.openErr
		}
		return nil, nil, errBrowserEnded
	}

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	stop := context.AfterFunc(s.ctx, func() { cancel(errBrowserEnded) })
	defer stop()

	if s.url == "" {
		if err := b.open(ctx, s, image, deadline); err != nil {
			s.openErr = err
			b.end(s)
			return nil, nil, err
		}
		b.mu.Lock()
		s.opened = true
		b.mu.Unlock()
	}
	resp, dead, err := b.post(ctx, s, body)
	if dead {
		if b.log != nil {
			b.log.Warning("agent browser %s: session container unreachable, ending it: %v", s.tag, err)
		}
		b.end(s)
		return nil, nil, errBrowserEnded
	}
	if err != nil {
		return nil, nil, err
	}
	if isBrowserCloseCall(body) {
		b.end(s)
		return resp, nil, nil
	}
	var png []byte
	if left := deadline.Sub(b.clock.Now()); liveView && left >= browserLiveViewMin {
		png = b.liveView(ctx, s)
	}
	return resp, png, nil
}

// acquire returns key's session, creating it (and taking a slot of the worker
// and of workspace) if absent.
func (b *browserMCP) acquire(ctx context.Context, workspace string, ownWorker bool, key, image string) (*browserSession, error) {
	if s, err := b.existing(workspace, key); s != nil || err != nil {
		return s, err
	}
	if !b.imageReady(ctx, image) {
		return nil, errBrowserPulling
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		return nil, errBrowserStopped
	}
	if s := b.sessions[key]; s != nil {
		if !s.ownedByLocked(workspace) {
			return nil, errBrowserForeign
		}
		if err := b.useLocked(s); err != nil {
			return nil, err
		}
		return s, nil
	}
	if len(b.sessions) >= browserMaxSessions {
		return nil, errBrowserLimit
	}
	if !ownWorker && b.workspaceCountLocked(workspace) >= browserMaxSessionsPerWorkspace {
		return nil, errBrowserWorkspaceLimit
	}
	sctx, cancel := context.WithCancel(context.Background())
	s := &browserSession{key: key, workspace: workspace, publicOnly: b.publicOnly || b.sharedPublicOnly && !ownWorker, tag: browserSessionTag(key), lock: make(chan struct{}, 1), ctx: sctx, cancel: cancel, users: 1}
	b.sessions[key] = s
	return s, nil
}

func (b *browserMCP) workspaceCountLocked(workspace string) int {
	n := 0
	for _, s := range b.sessions {
		if s.workspace == workspace {
			n++
		}
	}
	return n
}

func (b *browserMCP) existing(workspace, key string) (*browserSession, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		return nil, errBrowserStopped
	}
	s := b.sessions[key]
	if s == nil {
		return nil, nil
	}
	if !s.ownedByLocked(workspace) {
		return nil, errBrowserForeign
	}
	if err := b.useLocked(s); err != nil {
		return nil, err
	}
	return s, nil
}

// useLocked adds a call to s, or refuses it when s already has
// browserMaxCallsPerSession (running and waiting).
func (b *browserMCP) useLocked(s *browserSession) error {
	if s.users >= browserMaxCallsPerSession {
		return errBrowserQueued
	}
	s.users++
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	return nil
}

// release ends a call's use of s; the last one arms the idle timer.
func (b *browserMCP) release(s *browserSession) {
	b.mu.Lock()
	defer b.mu.Unlock()
	s.users--
	if s.gone || s.users > 0 {
		return
	}
	// Its only callers gave up before starting it: free the slot now.
	if !s.opened {
		b.endLocked(s)
		return
	}
	s.idleGen++
	gen := s.idleGen
	s.idle = b.clock.AfterFunc(browserIdleTTL, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		// A timer that fired while a new call took the session is stale.
		if s.users == 0 && s.idleGen == gen {
			if b.log != nil {
				b.log.Info("agent browser %s idle for %s: closing it", s.tag, browserIdleTTL)
			}
			b.endLocked(s)
		}
	})
}

func (b *browserMCP) isGone(s *browserSession) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return s.gone
}

// imageReady reports whether the engine holds image; when it does not, a
// background pull starts. An inspect error counts as ready: the container
// start then reports the real failure.
func (b *browserMCP) imageReady(ctx context.Context, image string) bool {
	if b.imagePresent == nil {
		return true
	}
	present, err := b.imagePresent(ctx, image)
	if err != nil || present {
		return true
	}
	if b.pullImage != nil {
		b.pullImage(image)
	}
	if b.log != nil {
		b.log.Info("agent browser image %s is not on this worker yet: pulling it in the background", image)
	}
	return false
}

// open starts s's container and waits until its MCP server answers
// initialize. Called with s.lock held.
func (b *browserMCP) open(ctx context.Context, s *browserSession, image string, deadline time.Time) error {
	if image == "" {
		return errors.New("no browser image for this session")
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return err
	}
	token := hex.EncodeToString(raw)
	owner := b.ownerID()
	execID, err := b.submit(ctx, execution.JobSpec{
		Tool:      "browser",
		Image:     image,
		JobID:     s.tag,
		WorkerID:  owner,
		Lane:      execution.AgentLane,
		Exclusive: true,
		// Pages are untrusted: nothing to reach or log in to the gateway.
		NoConnector: true,
		PublicOnly:  s.publicOnly,
		Limits:      map[string]any{execution.JobCPUKey: browserSessionCPU, execution.JobMemoryKey: browserSessionMemory},
		Env:         []string{"OASM_OBSCURA_MODE=session", "OBSCURA_MCP_TOKEN=" + token},
		ProxyEnv:    browserProxyEnv,
		Labels:      map[string]string{browserSessionLabel: s.tag},
	})
	if execID != "" {
		s.execID = execID // removed by the caller's failure path if err
	}
	if err != nil {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return fmt.Errorf("the browser could not start: %w", err)
	}
	s.token = token
	url, err := b.waitReady(ctx, s, deadline)
	if err != nil {
		return err
	}
	s.url = url
	if b.log != nil {
		b.log.Info("agent browser %s started (%s)", s.tag, execID)
	}
	return nil
}

// submit starts the container on a detached context: a Create cut off by the
// call's deadline could leave a container nobody removes. If the call ends
// first, the container is removed once Submit returns.
func (b *browserMCP) submit(ctx context.Context, spec execution.JobSpec) (string, error) {
	type result struct {
		id  string
		err error
	}
	var (
		mu        sync.Mutex
		abandoned bool
	)
	done := make(chan result, 1)
	b.removals.Add(1)
	go func() {
		defer b.removals.Done()
		sctx, cancel := context.WithTimeout(context.Background(), browserSubmitTimeout)
		defer cancel()
		id, err := b.exec.Submit(sctx, spec)
		mu.Lock()
		gaveUp := abandoned
		if !gaveUp {
			done <- result{id, err}
		}
		mu.Unlock()
		if gaveUp && err == nil {
			cctx, ccancel := newDetachedCleanupContext()
			defer ccancel()
			if cerr := b.exec.Cancel(cctx, id); cerr != nil && b.log != nil {
				b.log.Warning("agent browser %s: removing an abandoned container failed: %v", spec.JobID, cerr)
			}
		}
	}()
	select {
	case r := <-done:
		return r.id, r.err
	case <-ctx.Done():
	}
	mu.Lock()
	defer mu.Unlock()
	select {
	case r := <-done:
		// Started just in time: the caller's failure path removes it.
		if r.err == nil {
			return r.id, context.Cause(ctx)
		}
	default:
		abandoned = true
	}
	return "", context.Cause(ctx)
}

// waitReady waits for the container's address, then for initialize to
// answer, and sends notifications/initialized.
func (b *browserMCP) waitReady(ctx context.Context, s *browserSession, deadline time.Time) (string, error) {
	budget := min(browserReadyTimeout, deadline.Sub(b.clock.Now()))
	// Capped by the call's deadline, running out is the call timing out.
	expired := errBrowserUnready
	if budget < browserReadyTimeout {
		expired = errBrowserTimeout
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := b.clock.AfterFunc(budget, func() { cancel(expired) })
	defer timer.Stop()

	initialize := []byte(`{"jsonrpc":"2.0","id":"oasm-initialize","method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"oasm-worker","version":"1"}}}`)
	last := errors.New("no answer")
	for {
		res, err := b.exec.Inspect(ctx, s.execID)
		switch {
		case err != nil:
			last = err
		case !res.Running && res.Status != "" && res.Status != "created":
			return "", fmt.Errorf("the browser container %s (exit code %d)", res.Status, res.ExitCode)
		case res.Addr == "":
			last = errors.New("the browser container has no address on the connector network")
		default:
			url := "http://" + net.JoinHostPort(res.Addr, strconv.Itoa(b.port)) + "/mcp"
			if _, err = b.postURL(ctx, url, s.token, initialize); err == nil {
				if _, err = b.postURL(ctx, url, s.token, []byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)); err == nil {
					return url, nil
				}
			}
			last = err
		}
		t := time.NewTimer(browserReadyPoll)
		select {
		case <-ctx.Done():
			t.Stop()
			cause := context.Cause(ctx)
			if errors.Is(cause, errBrowserUnready) {
				return "", fmt.Errorf("%w: %v", errBrowserUnready, last)
			}
			return "", cause
		case <-t.C:
		}
	}
}

// post sends body to s. dead reports a transport failure while s was live:
// the container is gone (crash, OOM, kill).
func (b *browserMCP) post(ctx context.Context, s *browserSession, body []byte) (resp []byte, dead bool, err error) {
	resp, err = b.postURL(ctx, s.url, s.token, body)
	if err == nil {
		return resp, false, nil
	}
	if ctx.Err() != nil {
		return nil, false, context.Cause(ctx)
	}
	var status statusError
	if errors.As(err, &status) || errors.Is(err, errBrowserTooBig) {
		return nil, false, err
	}
	return nil, true, err
}

type statusError struct{ status string }

func (e statusError) Error() string { return "the browser answered " + e.status }

func (b *browserMCP) postURL(ctx context.Context, url, token string, body []byte) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	res, err := b.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, browserMaxResponse+1))
	if err != nil {
		return nil, err
	}
	if len(data) > browserMaxResponse {
		return nil, errBrowserTooBig
	}
	if res.StatusCode/100 != 2 {
		return nil, statusError{res.Status}
	}
	return data, nil
}

// liveView screenshots the page for the user's Browser tab; any failure only
// drops the picture.
func (b *browserMCP) liveView(ctx context.Context, s *browserSession) []byte {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	timer := b.clock.AfterFunc(browserLiveViewMin, cancel)
	defer timer.Stop()
	resp, err := b.postURL(ctx, s.url, s.token, []byte(`{"jsonrpc":"2.0","id":"oasm-live-view","method":"tools/call","params":{"name":"browser_screenshot","arguments":{}}}`))
	if err != nil {
		if b.log != nil {
			b.log.Warning("agent browser %s: live view failed: %v", s.tag, err)
		}
		return nil
	}
	var msg struct {
		Result struct {
			Content []struct {
				Type     string `json:"type"`
				MimeType string `json:"mimeType"`
				Data     string `json:"data"`
			} `json:"content"`
		} `json:"result"`
	}
	if json.Unmarshal(resp, &msg) != nil || len(msg.Result.Content) == 0 || msg.Result.Content[0].Type != "image" {
		return nil
	}
	png, err := base64.StdEncoding.DecodeString(msg.Result.Content[0].Data)
	if err != nil {
		return nil
	}
	return png
}

// isBrowserCloseCall reports a tools/call of browser_close: Obscura answers
// it, then the session ends.
func isBrowserCloseCall(body []byte) bool {
	var msg struct {
		Method string `json:"method"`
		Params struct {
			Name string `json:"name"`
		} `json:"params"`
	}
	return json.Unmarshal(body, &msg) == nil && msg.Method == "tools/call" && msg.Params.Name == "browser_close"
}

// Close ends key's session (BROWSER_CLOSE) when workspace opened it; the
// container is removed in the background.
func (b *browserMCP) Close(workspace, key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if s := b.sessions[key]; s != nil && s.ownedByLocked(workspace) {
		b.endLocked(s)
	}
}

// ownedByLocked reports whether workspace may use s. A session an older core
// opened has no workspace: the first workspace that reaches it after the
// upgrade takes it over (it moves to that workspace's bucket), so a running
// browser survives the upgrade. Caller holds b.mu.
func (s *browserSession) ownedByLocked(workspace string) bool {
	if s.workspace == "" && workspace != "" {
		s.workspace = workspace
	}
	return s.workspace == workspace
}

// Shutdown ends every session, refuses new calls and waits for the
// containers to be removed.
func (b *browserMCP) Shutdown() {
	b.mu.Lock()
	b.stopped = true
	for _, s := range b.sessions {
		b.endLocked(s)
	}
	b.mu.Unlock()
	b.removals.Wait()
	b.client.CloseIdleConnections()
}

func (b *browserMCP) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.sessions)
}

func (b *browserMCP) end(s *browserSession) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.endLocked(s)
}

// endLocked frees s's slot now and removes its container once the call
// using it (aborted by s.cancel) lets go.
func (b *browserMCP) endLocked(s *browserSession) {
	if s.gone {
		return
	}
	s.gone = true
	if b.sessions[s.key] == s {
		delete(b.sessions, s.key)
	}
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	s.cancel()
	b.removals.Add(1)
	go b.remove(s)
}

func (b *browserMCP) remove(s *browserSession) {
	defer b.removals.Done()
	s.lock <- struct{}{}
	id := s.execID
	s.execID = ""
	<-s.lock
	if id == "" {
		return
	}
	ctx, cancel := newDetachedCleanupContext()
	defer cancel()
	if err := b.exec.Cancel(ctx, id); err != nil {
		if b.log != nil {
			b.log.Warning("agent browser %s: removing its container failed: %v", s.tag, err)
		}
	} else if b.log != nil {
		b.log.Info("agent browser %s closed", s.tag)
	}
}

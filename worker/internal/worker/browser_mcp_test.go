package worker

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

// fakeBrowserClock is a manual clock: timers fire only from Advance.
type fakeBrowserClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeBrowserTimer
}

type fakeBrowserTimer struct {
	c       *fakeBrowserClock
	at      time.Time
	f       func()
	stopped bool
}

func newFakeBrowserClock() *fakeBrowserClock {
	return &fakeBrowserClock{now: time.Unix(1_800_000_000, 0)}
}

func (c *fakeBrowserClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeBrowserClock) AfterFunc(d time.Duration, f func()) browserTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeBrowserTimer{c: c, at: c.now.Add(d), f: f}
	c.timers = append(c.timers, t)
	return t
}

func (t *fakeBrowserTimer) Stop() bool {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	was := !t.stopped
	t.stopped = true
	return was
}

// Advance moves the clock and runs every timer now due, earliest first.
func (c *fakeBrowserClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	var due []*fakeBrowserTimer
	for _, t := range c.timers {
		if !t.stopped && !t.at.After(c.now) {
			t.stopped = true
			due = append(due, t)
		}
	}
	c.mu.Unlock()
	sort.SliceStable(due, func(i, j int) bool { return due[i].at.Before(due[j].at) })
	for _, t := range due {
		t.f()
	}
}

// fakeBrowserExec stands in for the execution manager: every container
// "listens" on 127.0.0.1, where the fake MCP server is.
type fakeBrowserExec struct {
	mu        sync.Mutex
	specs     []execution.JobSpec
	cancelled []string
	onSubmit  func()
	// submitCtxErr is Submit's ctx.Err() once its hook returned.
	submitCtxErr []error
}

func (f *fakeBrowserExec) Submit(ctx context.Context, spec execution.JobSpec) (string, error) {
	f.mu.Lock()
	f.specs = append(f.specs, spec)
	id := "exec-" + strconv.Itoa(len(f.specs))
	hook := f.onSubmit
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	f.mu.Lock()
	f.submitCtxErr = append(f.submitCtxErr, ctx.Err())
	f.mu.Unlock()
	return id, nil
}

func (f *fakeBrowserExec) Inspect(context.Context, string) (runtime.InspectResult, error) {
	return runtime.InspectResult{Running: true, Addr: "127.0.0.1"}, nil
}

func (f *fakeBrowserExec) Cancel(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cancelled = append(f.cancelled, id)
	return nil
}

func (f *fakeBrowserExec) submitted() []execution.JobSpec {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.specs)
}

func (f *fakeBrowserExec) cancels() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.cancelled)
}

// waitCancels waits for the asynchronous container removals.
func (f *fakeBrowserExec) waitCancels(t *testing.T, n int) []string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for len(f.cancels()) < n && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	got := f.cancels()
	if len(got) != n {
		t.Fatalf("cancelled %v, want %d container(s)", got, n)
	}
	return got
}

type fakeMCPRequest struct {
	auth, contentType, accept string
	method, tool              string
}

// fakeMCP stands in for "obscura mcp --http" in every session container.
type fakeMCP struct {
	port int
	srv  *httptest.Server

	mu   sync.Mutex
	reqs []fakeMCPRequest
	// dead tokens get their connection dropped: the container is gone.
	dead map[string]bool
	// onTool runs before a tools/call is answered.
	onTool func(r *http.Request, name string)
	// onInit runs before initialize is answered.
	onInit func(r *http.Request)
}

var fakeLivePNG = []byte("\x89PNG\r\n\x1a\nlive-view")

func newFakeMCP(t *testing.T) *fakeMCP {
	t.Helper()
	f := &fakeMCP{dead: map[string]bool{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	_, port, _ := net.SplitHostPort(f.srv.Listener.Addr().String())
	f.port, _ = strconv.Atoi(port)
	return f
}

func (f *fakeMCP) serve(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/mcp" || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	auth := r.Header.Get("Authorization")
	f.mu.Lock()
	dead := f.dead[strings.TrimPrefix(auth, "Bearer ")]
	f.mu.Unlock()
	if dead {
		if hj, ok := w.(http.Hijacker); ok {
			if c, _, err := hj.Hijack(); err == nil {
				_ = c.Close()
			}
		}
		return
	}
	var msg struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			Name string `json:"name"`
		} `json:"params"`
	}
	body, _ := io.ReadAll(r.Body)
	_ = json.Unmarshal(body, &msg)
	f.mu.Lock()
	f.reqs = append(f.reqs, fakeMCPRequest{auth: auth, contentType: r.Header.Get("Content-Type"), accept: r.Header.Get("Accept"), method: msg.Method, tool: msg.Params.Name})
	onTool, onInit := f.onTool, f.onInit
	f.mu.Unlock()
	if !strings.HasPrefix(auth, "Bearer ") {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	switch msg.Method {
	case "initialize":
		if onInit != nil {
			onInit(r)
		}
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"obscura"}}}`, msg.ID)
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
	case "tools/call":
		if onTool != nil {
			onTool(r, msg.Params.Name)
		}
		switch msg.Params.Name {
		case "browser_screenshot":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","mimeType":"image/png","data":%q}]}}`, msg.ID, base64.StdEncoding.EncodeToString(fakeLivePNG))
		case "big":
			_, _ = w.Write(bytes.Repeat([]byte(" "), browserMaxResponse+1))
		default:
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok %s"}]}}`, msg.ID, msg.Params.Name)
		}
	default:
		http.Error(w, "unknown method", http.StatusBadRequest)
	}
}

func (f *fakeMCP) requests() []fakeMCPRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.reqs)
}

func (f *fakeMCP) kill(token string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dead[token] = true
}

func (f *fakeMCP) tools() []string {
	var out []string
	for _, r := range f.requests() {
		if r.method == "tools/call" {
			out = append(out, r.tool)
		}
	}
	return out
}

const testBrowserImage = "ghcr.io/oasm-platform/connector-obscura:0.2.9"

func newTestBrowserMCP(t *testing.T, srv *fakeMCP, publicOnly bool) (*browserMCP, *fakeBrowserExec, *fakeBrowserClock) {
	t.Helper()
	exec := &fakeBrowserExec{}
	clock := newFakeBrowserClock()
	b := newBrowserMCP(exec, func() string { return "owner-1" }, publicOnly)
	b.clock = clock
	b.port = srv.port
	t.Cleanup(b.Shutdown)
	return b, exec, clock
}

func toolCall(name string) []byte {
	return []byte(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"` + name + `","arguments":{}}}`)
}

func specToken(t *testing.T, spec execution.JobSpec) string {
	t.Helper()
	for _, kv := range spec.Env {
		if v, ok := strings.CutPrefix(kv, "OBSCURA_MCP_TOKEN="); ok {
			return v
		}
	}
	t.Fatalf("spec has no OBSCURA_MCP_TOKEN: %v", spec.Env)
	return ""
}

func mustCall(t *testing.T, b *browserMCP, key, tool string, liveView bool) ([]byte, []byte) {
	t.Helper()
	resp, png, err := b.Call(context.Background(), "ws-"+key, false, key, testBrowserImage, toolCall(tool), liveView)
	if err != nil {
		t.Fatalf("%s %s: %v", key, tool, err)
	}
	return resp, png
}

func TestCallOpensOneContainerPerKey(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)

	resp, _ := mustCall(t, b, "b-a", "browser_navigate", false)
	if !strings.Contains(string(resp), "ok browser_navigate") {
		t.Fatalf("response = %s", resp)
	}
	mustCall(t, b, "b-b", "browser_snapshot", false)
	mustCall(t, b, "b-a", "browser_click", false)

	specs := exec.submitted()
	if len(specs) != 2 {
		t.Fatalf("submitted %d containers, want one per key", len(specs))
	}
	ta, tb := specToken(t, specs[0]), specToken(t, specs[1])
	if ta == tb || len(ta) != 64 {
		t.Fatalf("tokens %q and %q: want two distinct 64-hex tokens", ta, tb)
	}
	var byTool = map[string]string{}
	for _, r := range srv.requests() {
		if r.method == "tools/call" {
			byTool[r.tool] = strings.TrimPrefix(r.auth, "Bearer ")
		}
	}
	if byTool["browser_navigate"] != ta || byTool["browser_click"] != ta || byTool["browser_snapshot"] != tb {
		t.Fatalf("calls went to the wrong session: %v (a=%s b=%s)", byTool, ta, tb)
	}
	// initialize + notifications/initialized once per session.
	var inits, notes int
	for _, r := range srv.requests() {
		switch r.method {
		case "initialize":
			inits++
		case "notifications/initialized":
			notes++
		}
	}
	if inits != 2 || notes != 2 {
		t.Fatalf("initialize=%d initialized=%d, want 2 each", inits, notes)
	}
	if b.count() != 2 {
		t.Fatalf("live sessions = %d, want 2", b.count())
	}
}

func TestLimitRefusesNinth(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	for i := range browserMaxSessions {
		mustCall(t, b, fmt.Sprintf("b-%d", i), "browser_navigate", false)
	}
	_, _, err := b.Call(context.Background(), "ws-test", false, "b-ninth", testBrowserImage, toolCall("browser_navigate"), false)
	const want = "the worker's browser limit (8) is reached; call browser_close on a browser you no longer need, or retry later"
	if err == nil || err.Error() != want {
		t.Fatalf("ninth session: err = %v, want %q", err, want)
	}
	if n := len(exec.submitted()); n != browserMaxSessions {
		t.Fatalf("submitted %d containers, want %d", n, browserMaxSessions)
	}
	if c := exec.cancels(); len(c) != 0 {
		t.Fatalf("a live browser was evicted: %v", c)
	}
	// A live session still answers at the limit.
	mustCall(t, b, "b-3", "browser_snapshot", false)
}

func TestWorkspaceLimitRefusesFifthOfOneWorkspace(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	call := func(ws, key string) error {
		_, _, err := b.Call(context.Background(), ws, false, key, testBrowserImage, toolCall("browser_navigate"), false)
		return err
	}
	for i := range browserMaxSessionsPerWorkspace {
		if err := call("ws-a", fmt.Sprintf("b-a%d", i)); err != nil {
			t.Fatalf("session %d of ws-a: %v", i, err)
		}
	}
	const want = "this workspace already has 4 browsers open on this worker; close one with browser_close or wait for one to finish"
	if err := call("ws-a", "b-a-fifth"); err == nil || err.Error() != want {
		t.Fatalf("fifth session of ws-a: err = %v, want %q", err, want)
	}
	if n := len(exec.submitted()); n != browserMaxSessionsPerWorkspace {
		t.Fatalf("submitted %d containers, want %d", n, browserMaxSessionsPerWorkspace)
	}
	// Its live browsers still answer, and another workspace still gets one.
	if err := call("ws-a", "b-a2"); err != nil {
		t.Fatalf("a live ws-a browser at its cap: %v", err)
	}
	if err := call("ws-b", "b-b0"); err != nil {
		t.Fatalf("ws-b refused while ws-a is at its cap: %v", err)
	}
	// Closing one frees the workspace's slot.
	b.Close("ws-a", "b-a0")
	if err := call("ws-a", "b-a-fifth"); err != nil {
		t.Fatalf("ws-a after a close: %v", err)
	}
}

// On a workspace's own worker nobody else shares the browsers: only the
// worker's cap applies.
func TestWorkspaceLimitOnlyOnSharedWorker(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, _ := newTestBrowserMCP(t, srv, false)
	for i := range browserMaxSessions {
		if _, _, err := b.Call(context.Background(), "ws-a", true, fmt.Sprintf("b-%d", i), testBrowserImage, toolCall("browser_navigate"), false); err != nil {
			t.Fatalf("session %d on ws-a's own worker: %v", i, err)
		}
	}
	_, _, err := b.Call(context.Background(), "ws-a", true, "b-ninth", testBrowserImage, toolCall("browser_navigate"), false)
	if !errors.Is(err, errBrowserLimit) {
		t.Fatalf("ninth session: err = %v, want the worker limit", err)
	}
}

// An older core sends no workspace: those calls share one capped bucket.
func TestWorkspaceLimitAppliesToCallsWithoutWorkspace(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, _ := newTestBrowserMCP(t, srv, false)
	for i := range browserMaxSessionsPerWorkspace {
		if _, _, err := b.Call(context.Background(), "", false, fmt.Sprintf("b-%d", i), testBrowserImage, toolCall("browser_navigate"), false); err != nil {
			t.Fatalf("session %d without a workspace: %v", i, err)
		}
	}
	_, _, err := b.Call(context.Background(), "", false, "b-fifth", testBrowserImage, toolCall("browser_navigate"), false)
	if !errors.Is(err, errBrowserWorkspaceLimit) {
		t.Fatalf("fifth session without a workspace: err = %v, want the workspace limit", err)
	}
}

// blockTool makes the fake MCP hold every call of tool until the returned
// release runs (also at cleanup), and reports each one that started.
func blockTool(t *testing.T, srv *fakeMCP, tool string) (started <-chan struct{}, release func()) {
	t.Helper()
	gate, began := make(chan struct{}), make(chan struct{}, 64)
	var once sync.Once
	release = func() { once.Do(func() { close(gate) }) }
	t.Cleanup(release)
	srv.mu.Lock()
	srv.onTool = func(_ *http.Request, name string) {
		if name == tool {
			began <- struct{}{}
			<-gate
		}
	}
	srv.mu.Unlock()
	return began, release
}

// waitUsers waits until key's session has n calls on it (running or queued).
func waitUsers(t *testing.T, b *browserMCP, key string, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		b.mu.Lock()
		s := b.sessions[key]
		got := 0
		if s != nil {
			got = s.users
		}
		b.mu.Unlock()
		if got == n {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("session %s never had %d calls on it", key, n)
}

// One call runs and two wait on a session; a fourth is refused at once,
// before it takes anything, and the three still finish.
func TestSessionQueueRefusesFourthCall(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, _ := newTestBrowserMCP(t, srv, false)
	mustCall(t, b, "b-q", "browser_navigate", false)
	started, release := blockTool(t, srv, "browser_wait_for")

	errs := make(chan error, browserMaxCallsPerSession)
	for range browserMaxCallsPerSession {
		go func() {
			_, _, err := b.Call(context.Background(), "ws-b-q", false, "b-q", testBrowserImage, toolCall("browser_wait_for"), false)
			errs <- err
		}()
	}
	<-started
	waitUsers(t, b, "b-q", browserMaxCallsPerSession)

	begin := time.Now()
	_, _, err := b.Call(context.Background(), "ws-b-q", false, "b-q", testBrowserImage, toolCall("browser_snapshot"), false)
	const want = "too many browser actions are queued on this browser; wait for the previous ones to finish and retry"
	if err == nil || err.Error() != want {
		t.Fatalf("fourth call: err = %v, want %q", err, want)
	}
	if d := time.Since(begin); d > time.Second {
		t.Fatalf("fourth call took %s to be refused", d)
	}
	if n := len(b.callSlots); n != 1 {
		t.Fatalf("%d call slots taken, want only the running call's", n)
	}

	release()
	for range browserMaxCallsPerSession {
		if err := <-errs; err != nil {
			t.Fatalf("queued call: %v", err)
		}
	}
}

// Calls waiting for their session take no call slot, so one workspace
// queueing on its browser cannot starve another workspace's browser.
func TestQueuedCallsHoldNoCallSlot(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, _ := newTestBrowserMCP(t, srv, false)
	b.callSlots = make(chan struct{}, 2)
	mustCall(t, b, "b-busy", "browser_navigate", false)
	started, _ := blockTool(t, srv, "browser_wait_for")
	for range browserMaxCallsPerSession {
		go func() {
			_, _, _ = b.Call(context.Background(), "ws-b-busy", false, "b-busy", testBrowserImage, toolCall("browser_wait_for"), false)
		}()
	}
	<-started
	waitUsers(t, b, "b-busy", browserMaxCallsPerSession)

	if _, _, err := b.Call(context.Background(), "ws-other", false, "b-other", testBrowserImage, toolCall("browser_navigate"), false); err != nil {
		t.Fatalf("another workspace's browser while one session has calls queued: %v", err)
	}
}

// With every call slot taken by running calls, the next one is refused as
// busy instead of waiting.
func TestCallSlotsBoundRunningCalls(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, _ := newTestBrowserMCP(t, srv, false)
	b.callSlots = make(chan struct{}, 1)
	mustCall(t, b, "b-1", "browser_navigate", false)
	started, _ := blockTool(t, srv, "browser_wait_for")
	go func() {
		_, _, _ = b.Call(context.Background(), "ws-b-1", false, "b-1", testBrowserImage, toolCall("browser_wait_for"), false)
	}()
	<-started
	_, _, err := b.Call(context.Background(), "ws-b-2", false, "b-2", testBrowserImage, toolCall("browser_navigate"), false)
	if !errors.Is(err, errBrowserBusy) {
		t.Fatalf("call with every slot taken: err = %v, want %v", err, errBrowserBusy)
	}
}

// A session belongs to the workspace that opened it: a call or close from
// another workspace gets nothing from it, and learns nothing about it.
func TestSessionBoundToItsWorkspace(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	if _, _, err := b.Call(context.Background(), "ws-a", false, "b-x", testBrowserImage, toolCall("browser_navigate"), false); err != nil {
		t.Fatal(err)
	}

	_, _, err := b.Call(context.Background(), "ws-b", false, "b-x", testBrowserImage, toolCall("browser_snapshot"), false)
	if err == nil || err.Error() != "the browser call failed on the worker" {
		t.Fatalf("call from another workspace: err = %v, want the generic failure", err)
	}
	if got := srv.tools(); slices.Contains(got, "browser_snapshot") {
		t.Fatalf("another workspace's call reached the session: %v", got)
	}
	b.Close("ws-b", "b-x")
	if b.count() != 1 || len(exec.cancels()) != 0 {
		t.Fatalf("a close from another workspace ended the session (live=%d cancels=%v)", b.count(), exec.cancels())
	}

	mustCallIn(t, b, "ws-a", "b-x", "browser_snapshot")
	b.Close("ws-a", "b-x")
	exec.waitCancels(t, 1)
}

// A session an older core opened (no workspace) is taken over by the first
// workspace that calls or closes it after the upgrade; from then on it is
// bound like any other.
func TestUnboundSessionAdoptedByFirstWorkspace(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	mustCallIn(t, b, "", "b-old", "browser_navigate")
	mustCallIn(t, b, "", "b-old2", "browser_navigate")

	mustCallIn(t, b, "ws-a", "b-old", "browser_snapshot")
	if _, _, err := b.Call(context.Background(), "ws-b", false, "b-old", testBrowserImage, toolCall("browser_snapshot"), false); !errors.Is(err, errBrowserForeign) {
		t.Fatalf("another workspace after the adoption: err = %v, want the generic failure", err)
	}
	// An older core's call no longer reaches an adopted session
	if _, _, err := b.Call(context.Background(), "", false, "b-old", testBrowserImage, toolCall("browser_snapshot"), false); !errors.Is(err, errBrowserForeign) {
		t.Fatalf("empty workspace after the adoption: err = %v, want the generic failure", err)
	}
	b.Close("", "b-old")
	if b.count() != 2 {
		t.Fatalf("an empty-workspace close ended an adopted session (live=%d)", b.count())
	}

	// A close from a new core adopts and ends an unbound session
	b.Close("ws-a", "b-old2")
	exec.waitCancels(t, 1)
	if b.count() != 1 {
		t.Fatalf("live sessions = %d after closing the unbound one, want 1", b.count())
	}
}

func mustCallIn(t *testing.T, b *browserMCP, workspace, key, tool string) {
	t.Helper()
	if _, _, err := b.Call(context.Background(), workspace, false, key, testBrowserImage, toolCall(tool), false); err != nil {
		t.Fatalf("%s %s %s: %v", workspace, key, tool, err)
	}
}

func TestBrowserCloseToolEndsSession(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	mustCall(t, b, "b-a", "browser_navigate", false)

	resp, png := mustCall(t, b, "b-a", "browser_close", true)
	if !strings.Contains(string(resp), "ok browser_close") || png != nil {
		t.Fatalf("browser_close: resp=%s png=%d bytes", resp, len(png))
	}
	if b.count() != 0 {
		t.Fatalf("live sessions = %d after browser_close, want 0", b.count())
	}
	if got := exec.waitCancels(t, 1); got[0] != "exec-1" {
		t.Fatalf("cancelled %v, want exec-1", got)
	}
	if slices.Contains(srv.tools(), "browser_screenshot") {
		t.Fatal("live view taken of a closed browser")
	}
	mustCall(t, b, "b-a", "browser_navigate", false)
	if n := len(exec.submitted()); n != 2 {
		t.Fatalf("submitted %d containers, want a new one after browser_close", n)
	}
}

func TestIdleTTLCloses(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, clock := newTestBrowserMCP(t, srv, false)
	mustCall(t, b, "b-a", "browser_navigate", false)

	clock.Advance(browserIdleTTL - time.Second)
	mustCall(t, b, "b-a", "browser_snapshot", false) // resets the idle timer
	clock.Advance(browserIdleTTL - time.Second)
	if b.count() != 1 || len(exec.cancels()) != 0 {
		t.Fatalf("session closed before its idle TTL: sessions=%d cancels=%v", b.count(), exec.cancels())
	}
	clock.Advance(time.Second)
	if b.count() != 0 {
		t.Fatalf("live sessions = %d after the idle TTL, want 0", b.count())
	}
	exec.waitCancels(t, 1)
}

func TestDeadContainerEndsSession(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	mustCall(t, b, "b-a", "browser_navigate", false)
	srv.kill(specToken(t, exec.submitted()[0]))

	_, _, err := b.Call(context.Background(), "ws-b-a", false, "b-a", testBrowserImage, toolCall("browser_snapshot"), false)
	if err == nil || err.Error() != "browser session ended" {
		t.Fatalf("call to a dead container: err = %v, want %q", err, "browser session ended")
	}
	if b.count() != 0 {
		t.Fatalf("live sessions = %d, want the dead one dropped", b.count())
	}
	exec.waitCancels(t, 1)

	mustCall(t, b, "b-a", "browser_snapshot", false)
	if n := len(exec.submitted()); n != 2 {
		t.Fatalf("submitted %d containers, want a new one after the session ended", n)
	}
}

func TestColdImageRetryable(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	var pulls []string
	b.imagePresent = func(context.Context, string) (bool, error) { return false, nil }
	b.pullImage = func(ref string) { pulls = append(pulls, ref) }

	_, _, err := b.Call(context.Background(), "ws-test", false, "b-a", testBrowserImage, toolCall("browser_navigate"), false)
	if err == nil || err.Error() != "browser image is downloading, retry in a minute" {
		t.Fatalf("cold image: err = %v", err)
	}
	if !slices.Equal(pulls, []string{testBrowserImage}) {
		t.Fatalf("pulls = %v, want one background pull of %s", pulls, testBrowserImage)
	}
	if len(exec.submitted()) != 0 || b.count() != 0 {
		t.Fatalf("cold image used a slot: submits=%d sessions=%d", len(exec.submitted()), b.count())
	}

	b.imagePresent = func(context.Context, string) (bool, error) { return true, nil }
	mustCall(t, b, "b-a", "browser_navigate", false)
	if len(pulls) != 1 {
		t.Fatalf("pulled again with the image present: %v", pulls)
	}
}

func TestDeadlineCoversStart(t *testing.T) {
	t.Run("slow start", func(t *testing.T) {
		srv := newFakeMCP(t)
		b, exec, clock := newTestBrowserMCP(t, srv, false)
		// Creating the container ate 50 s of the call's 55 s.
		exec.onSubmit = func() { clock.Advance(50 * time.Second) }
		initSeen := make(chan struct{}, 1)
		srv.onInit = func(r *http.Request) {
			initSeen <- struct{}{}
			<-r.Context().Done() // Obscura never answers
		}
		errc := make(chan error, 1)
		go func() {
			_, _, err := b.Call(context.Background(), "ws-test", false, "b-a", testBrowserImage, toolCall("browser_navigate"), false)
			errc <- err
		}()
		select {
		case <-initSeen:
		case <-time.After(5 * time.Second):
			t.Fatal("readiness probe never reached the session")
		}
		clock.Advance(5 * time.Second)
		var err error
		select {
		case err = <-errc:
		case <-time.After(5 * time.Second):
			t.Fatal("call did not end at the 55 s deadline")
		}
		const want = "timed out; the page state is unknown — take a snapshot before retrying"
		if err == nil || err.Error() != want {
			t.Fatalf("err = %v, want %q", err, want)
		}
		if b.count() != 0 {
			t.Fatalf("live sessions = %d, want the half-started one dropped", b.count())
		}
		exec.waitCancels(t, 1)
	})

	t.Run("live view skipped near the deadline", func(t *testing.T) {
		srv := newFakeMCP(t)
		b, _, clock := newTestBrowserMCP(t, srv, false)
		srv.onTool = func(_ *http.Request, name string) {
			if name == "browser_click" {
				clock.Advance(51 * time.Second) // 4 s left
			}
		}
		resp, png := mustCall(t, b, "b-a", "browser_click", true)
		if !strings.Contains(string(resp), "ok browser_click") {
			t.Fatalf("response = %s", resp)
		}
		if png != nil || slices.Contains(srv.tools(), "browser_screenshot") {
			t.Fatal("live view taken with less than 5 s left")
		}
	})
}

func TestLiveViewOnlyWhenAsked(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, _ := newTestBrowserMCP(t, srv, false)

	_, png := mustCall(t, b, "b-a", "browser_navigate", false)
	if png != nil || slices.Contains(srv.tools(), "browser_screenshot") {
		t.Fatal("live view taken without browser_live_view")
	}
	_, png = mustCall(t, b, "b-a", "browser_click", true)
	if !bytes.Equal(png, fakeLivePNG) {
		t.Fatalf("live view = %q, want the decoded PNG", png)
	}
	if got := srv.tools(); !slices.Equal(got, []string{"browser_navigate", "browser_click", "browser_screenshot"}) {
		t.Fatalf("tool calls = %v", got)
	}
}

func TestRequestsUseBearerAndNoProxy(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)

	// A proxy in the worker's own environment must not reroute the session
	// (net/http never proxies loopback, so the fake server cannot show it).
	tr, ok := b.client.Transport.(*http.Transport)
	if !ok || tr.Proxy != nil {
		t.Fatalf("session transport = %T with a proxy func, want Proxy: nil", b.client.Transport)
	}
	mustCall(t, b, "b-a", "browser_navigate", true)
	token := specToken(t, exec.submitted()[0])
	for _, r := range srv.requests() {
		if r.auth != "Bearer "+token {
			t.Errorf("%s %s: Authorization = %q", r.method, r.tool, r.auth)
		}
		if r.contentType != "application/json" || r.accept != "application/json, text/event-stream" {
			t.Errorf("%s: Content-Type=%q Accept=%q", r.method, r.contentType, r.accept)
		}
	}

	_, _, err := b.Call(context.Background(), "ws-b-a", false, "b-a", testBrowserImage, toolCall("big"), false)
	if err == nil || err.Error() != "the browser response was too large (over 16 MiB); ask for less, e.g. a smaller snapshot" {
		t.Fatalf("oversized response: err = %v", err)
	}
}

func TestSandboxedIsPublicOnly(t *testing.T) {
	for _, publicOnly := range []bool{true, false} {
		srv := newFakeMCP(t)
		b, exec, _ := newTestBrowserMCP(t, srv, publicOnly)
		mustCall(t, b, "b-a", "browser_navigate", false)
		spec := exec.submitted()[0]
		if spec.PublicOnly != publicOnly {
			t.Errorf("sandboxed=%t: PublicOnly = %t", publicOnly, spec.PublicOnly)
		}
		if spec.Image != testBrowserImage || !spec.Exclusive || !spec.NoConnector || spec.Lane != execution.AgentLane ||
			spec.ProxyEnv != "ALL_PROXY" || spec.DirectEgress || spec.WorkerID != "owner-1" {
			t.Errorf("spec image=%q exclusive=%t noConnector=%t lane=%q proxyEnv=%q direct=%t owner=%q",
				spec.Image, spec.Exclusive, spec.NoConnector, spec.Lane, spec.ProxyEnv, spec.DirectEgress, spec.WorkerID)
		}
		if !slices.Contains(spec.Env, "OASM_OBSCURA_MODE=session") {
			t.Errorf("env %v lacks OASM_OBSCURA_MODE=session", spec.Env)
		}
		if spec.Limits[execution.JobCPUKey] != "1" || spec.Limits[execution.JobMemoryKey] != "1Gi" {
			t.Errorf("limits = %v, want 1 CPU / 1Gi", spec.Limits)
		}
		// The key is the session's only handle: only a hash leaves the worker.
		if tag := spec.Labels[browserSessionLabel]; tag == "" || strings.Contains(tag, "b-a") || spec.JobID != tag {
			t.Errorf("label %q, JobID %q", tag, spec.JobID)
		}
	}
}

// Concurrent first calls of one key share one container.
func TestConcurrentFirstCallsShareSession(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	var wg sync.WaitGroup
	for range browserMaxCallsPerSession {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mustCall(t, b, "b-a", "browser_snapshot", false)
		}()
	}
	wg.Wait()
	if n := len(exec.submitted()); n != 1 {
		t.Fatalf("submitted %d containers for one key", n)
	}
}

func TestCloseAndShutdownRemoveContainers(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	mustCall(t, b, "b-a", "browser_navigate", false)
	mustCall(t, b, "b-b", "browser_navigate", false)

	b.Close("ws-b-a", "b-a")
	b.Close("ws-b-a", "b-unknown")
	if b.count() != 1 {
		t.Fatalf("live sessions = %d after Close, want 1", b.count())
	}
	exec.waitCancels(t, 1)

	b.Shutdown()
	if got := exec.cancels(); len(got) != 2 {
		t.Fatalf("after Shutdown cancelled %v, want both containers", got)
	}
	if _, _, err := b.Call(context.Background(), "ws-test", false, "b-c", testBrowserImage, toolCall("browser_navigate"), false); err == nil {
		t.Fatal("Call after Shutdown succeeded")
	}
}

// A session whose callers all gave up before it started holds no slot.
func TestAbandonedSessionFreesSlot(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, _ := newTestBrowserMCP(t, srv, false)
	s, err := b.acquire(context.Background(), "ws-test", false, "b-a", testBrowserImage)
	if err != nil {
		t.Fatal(err)
	}
	b.release(s)
	if b.count() != 0 {
		t.Fatalf("live sessions = %d, want the unopened one dropped", b.count())
	}
	mustCall(t, b, "b-a", "browser_navigate", false)
	if b.count() != 1 || len(exec.submitted()) != 1 {
		t.Fatalf("sessions=%d submits=%d after a real call", b.count(), len(exec.submitted()))
	}
}

// A start that outlives its call is not cut off (that could leave a
// container nobody removes): it finishes on its own context and the
// container is removed.
func TestStartOutlivingCallIsRemoved(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, clock := newTestBrowserMCP(t, srv, false)
	entered, release := make(chan struct{}), make(chan struct{})
	exec.onSubmit = func() {
		close(entered)
		<-release
	}
	errc := make(chan error, 1)
	go func() {
		_, _, err := b.Call(context.Background(), "ws-test", false, "b-a", testBrowserImage, toolCall("browser_navigate"), false)
		errc <- err
	}()
	<-entered
	clock.Advance(browserCallDeadline)
	if err := <-errc; err == nil || err.Error() != errBrowserTimeout.Error() {
		t.Fatalf("err = %v, want the timeout text", err)
	}
	if b.count() != 0 {
		t.Fatalf("live sessions = %d, want the slot freed", b.count())
	}
	close(release)
	if got := exec.waitCancels(t, 1); got[0] != "exec-1" {
		t.Fatalf("cancelled %v, want the late container", got)
	}
	exec.mu.Lock()
	defer exec.mu.Unlock()
	if exec.submitCtxErr[0] != nil {
		t.Fatalf("Submit's context ended with the call: %v", exec.submitCtxErr[0])
	}
}

// A readiness wait cut short by the call's deadline reports the timeout text.
func TestReadinessCappedByDeadlineIsTimeout(t *testing.T) {
	srv := newFakeMCP(t)
	b, _, clock := newTestBrowserMCP(t, srv, false)
	initSeen := make(chan struct{}, 1)
	srv.onInit = func(r *http.Request) {
		initSeen <- struct{}{}
		<-r.Context().Done()
	}
	s := &browserSession{execID: "exec-1", token: "t"}
	errc := make(chan error, 1)
	go func() {
		_, err := b.waitReady(context.Background(), s, clock.Now().Add(3*time.Second))
		errc <- err
	}()
	<-initSeen
	clock.Advance(3 * time.Second)
	if err := <-errc; err == nil || err.Error() != errBrowserTimeout.Error() {
		t.Fatalf("err = %v, want the timeout text", err)
	}
}

// A call that times out after reaching Obscura keeps the session: the page
// may have changed, so the model is told to snapshot, not to start over.
func TestTimeoutDuringCallKeepsSession(t *testing.T) {
	srv := newFakeMCP(t)
	b, exec, clock := newTestBrowserMCP(t, srv, false)
	mustCall(t, b, "b-a", "browser_navigate", false)
	srv.onTool = func(r *http.Request, name string) {
		if name == "browser_wait_for" {
			clock.Advance(browserCallDeadline)
			<-r.Context().Done()
		}
	}
	_, _, err := b.Call(context.Background(), "ws-b-a", false, "b-a", testBrowserImage, toolCall("browser_wait_for"), true)
	if err == nil || err.Error() != errBrowserTimeout.Error() {
		t.Fatalf("err = %v, want the timeout text", err)
	}
	if b.count() != 1 || len(exec.cancels()) != 0 {
		t.Fatalf("sessions=%d cancels=%v, want the session kept", b.count(), exec.cancels())
	}
	mustCall(t, b, "b-a", "browser_snapshot", false)
	if n := len(exec.submitted()); n != 1 {
		t.Fatalf("submitted %d containers, want the same session reused", n)
	}
}

// With the sandbox as the default, only another workspace's sessions are kept
// off the private addresses the operator allowed.
func TestDefaultSandboxKeepsPrivateTargetsForTheOwnWorkspace(t *testing.T) {
	for _, own := range []bool{true, false} {
		srv := newFakeMCP(t)
		b, exec, _ := newTestBrowserMCP(t, srv, false)
		b.sharedPublicOnly = true
		if _, _, err := b.Call(context.Background(), "ws-1", own, "b-a", testBrowserImage, toolCall("browser_navigate"), false); err != nil {
			t.Fatal(err)
		}
		if spec := exec.submitted()[0]; spec.PublicOnly == own {
			t.Errorf("own worker = %v: PublicOnly = %v", own, spec.PublicOnly)
		}
	}
}

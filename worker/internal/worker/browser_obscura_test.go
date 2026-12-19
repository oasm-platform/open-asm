package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

// fakeObscuraServe stands in for "obscura serve" in a session container: it
// answers the readiness probe and every CDP request with an empty result.
type fakeObscuraServe struct {
	port int

	mu     sync.Mutex
	bearer []string // Authorization of each websocket dial
	conns  []*websocket.Conn
	closed chan struct{}
}

// crash drops every CDP connection, as a killed or OOM'd container does.
func (f *fakeObscuraServe) crash() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.conns {
		_ = c.CloseNow()
	}
}

func newFakeObscuraServe(t *testing.T) *fakeObscuraServe {
	t.Helper()
	f := &fakeObscuraServe{closed: make(chan struct{}, 16)}
	mux := http.NewServeMux()
	mux.HandleFunc("/json/version", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			http.Error(w, "no token", http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"Browser":"Obscura/0.2.9"}`))
	})
	mux.HandleFunc("/devtools/browser", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.bearer = append(f.bearer, r.Header.Get("Authorization"))
		f.mu.Unlock()
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		f.mu.Lock()
		f.conns = append(f.conns, c)
		f.mu.Unlock()
		defer func() { f.closed <- struct{}{} }()
		defer c.CloseNow()
		for {
			_, data, err := c.Read(context.Background())
			if err != nil {
				return
			}
			var req fakeReq
			if json.Unmarshal(data, &req) != nil {
				return
			}
			if c.Write(context.Background(), websocket.MessageText, []byte(`{"id":`+itoa(req.ID)+`,"result":{}}`)) != nil {
				return
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	f.port, _ = strconv.Atoi(port)
	return f
}

func (f *fakeObscuraServe) bearers() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.bearer...)
}

// newTestObscura wires an obscura backend to a real execution manager over a
// fake container runtime whose containers all "listen" on srv.
func newTestObscura(t *testing.T, srv *fakeObscuraServe) (*obscuraBackend, *runtime.FakeRuntime, *execution.Manager) {
	t.Helper()
	rt := runtime.NewFakeRuntime()
	rt.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Running: true, Addr: "127.0.0.1"} })
	mgr := execution.NewManager(rt, 0)
	o := newObscuraBackend(mgr, func() string { return "owner-1" })
	o.cdpPort = srv.port
	return o, rt, mgr
}

func envValue(env []string, key string) (string, bool) {
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			return v, true
		}
	}
	return "", false
}

func TestObscuraBackend_OpenStartsLabelledContainerWithProxyEnv(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	const image = "ghcr.io/oasm-platform/connector-obscura:0.2.9"

	var releases []func(context.Context) error
	for _, id := range []string{"b-1", "b-2"} {
		b, release, err := o.open(context.Background(), browserOpenRequest{SessionID: id, Image: image, PublicOnly: true})
		if err != nil {
			t.Fatalf("open %s: %v", id, err)
		}
		if b == nil {
			t.Fatalf("open %s: nil browser", id)
		}
		releases = append(releases, release)
	}
	t.Cleanup(func() {
		for _, r := range releases {
			_ = r(context.Background())
		}
	})

	if len(rt.CreateSpecs) != 2 {
		t.Fatalf("created %d containers, want one per session", len(rt.CreateSpecs))
	}
	tokens := map[string]bool{}
	for i, spec := range rt.CreateSpecs {
		id := []string{"b-1", "b-2"}[i]
		if spec.Image != image || spec.Lane != execution.AgentLane || !spec.Exclusive || !spec.PublicOnly || spec.DirectEgress || !spec.NoConnector {
			t.Errorf("%s: spec image=%q lane=%q exclusive=%t publicOnly=%t direct=%t noConnector=%t", id, spec.Image, spec.Lane, spec.Exclusive, spec.PublicOnly, spec.DirectEgress, spec.NoConnector)
		}
		// --font-dir: the image ships CJK and other scripts in /fonts; without
		// it they render as boxes in the Browser-tab image.
		wantCmd := []string{"/obscura", "serve", "--port", "9222", "--host", "0.0.0.0", "--allow-private-network", "--font-dir", "/fonts"}
		if !slices.Equal(spec.Entrypoint, wantCmd) {
			t.Errorf("%s: entrypoint = %q, want %q", id, spec.Entrypoint, wantCmd)
		}
		// The proxy reaches Obscura only through the env var it reads; the
		// runtime fills it with the execution's egress URL.
		if spec.ProxyEnv != "OBSCURA_PROXY" {
			t.Errorf("%s: ProxyEnv = %q", id, spec.ProxyEnv)
		}
		for _, arg := range spec.Entrypoint {
			if strings.Contains(arg, "proxy") || strings.Contains(arg, "socks") || strings.Contains(arg, "@") {
				t.Errorf("%s: proxy in argv: %q", id, spec.Entrypoint)
			}
		}
		for _, kv := range spec.Env {
			if k, _, _ := strings.Cut(kv, "="); strings.Contains(strings.ToLower(k), "proxy") {
				t.Errorf("%s: extra env sets %s; only the runtime sets the proxy", id, k)
			}
		}
		tok, ok := envValue(spec.Env, "OBSCURA_CDP_TOKEN")
		if !ok || !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(tok) {
			t.Errorf("%s: OBSCURA_CDP_TOKEN = %q, want 32 random bytes as hex", id, tok)
		}
		tokens[tok] = true
		if spec.Labels["oasm.browser-session"] != browserSessionTag(id) || spec.JobID != browserSessionTag(id) ||
			spec.Labels["oasm.worker"] != "owner-1" || spec.WorkerID != "owner-1" {
			t.Errorf("%s: labels = %v worker id = %q", id, spec.Labels, spec.WorkerID)
		}
		if spec.Limits[execution.JobCPUKey] == "" || spec.Limits[execution.JobMemoryKey] == "" {
			t.Errorf("%s: limits = %v, want agent-lane cpu and memory", id, spec.Limits)
		}
	}
	if len(tokens) != 2 {
		t.Fatal("the CDP token must be random per session")
	}
	got := srv.bearers()
	if len(got) != 2 || got[0] == got[1] || !tokens[strings.TrimPrefix(got[0], "Bearer ")] || !tokens[strings.TrimPrefix(got[1], "Bearer ")] {
		t.Fatalf("dialled with %q, want each session's own token", got)
	}
}

func TestObscuraBackend_PrivateWorkerIsNotPublicOnly(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	_, release, err := o.open(context.Background(), browserOpenRequest{SessionID: "b-1", Image: "img"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = release(context.Background()) }()
	if rt.CreateSpecs[0].PublicOnly {
		t.Fatal("PublicOnly is for sandboxed workers only")
	}
}

func TestObscuraBackend_CloseRemovesContainerAndReleasesExec(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, mgr := newTestObscura(t, srv)
	_, release, err := o.open(context.Background(), browserOpenRequest{SessionID: "b-1", Image: "img"})
	if err != nil {
		t.Fatal(err)
	}
	execID := rt.CreateSpecs[0].ExecID
	if _, ok := mgr.ExecToken(execID); !ok || mgr.ActiveCount() != 1 {
		t.Fatal("a session must be a live execution with its own egress token")
	}
	if err := release(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rt.CancelCallCount() != 1 {
		t.Fatalf("container stopped %d times, want 1", rt.CancelCallCount())
	}
	if _, ok := mgr.ExecToken(execID); ok || mgr.ActiveCount() != 0 {
		t.Fatal("release must end the execution and its egress token")
	}
	select {
	case <-srv.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("release must close the CDP websocket")
	}
}

func TestObscuraBackend_FailedStartReleasesExec(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, mgr := newTestObscura(t, srv)
	rt.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Status: "exited", ExitCode: 1} })
	_, _, err := o.open(context.Background(), browserOpenRequest{SessionID: "b-1", Image: "img"})
	if !errors.Is(err, errBrowserUnavailable) || !strings.Contains(err.Error(), "exited") {
		t.Fatalf("err = %v", err)
	}
	if rt.CancelCallCount() != 1 || mgr.ActiveCount() != 0 {
		t.Fatal("a container that never got ready must be removed")
	}
}

// R8: the runtime refuses a public-only container it cannot confine to the
// egress proxy. That must reach the agent as an error, not a panic or a leak.
func TestObscuraBackend_SubmitRefusalIsSessionError(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	rt.CreateErr = errors.New("public-only egress requires the egress proxy and an internal connector network")
	a := newAgentBrowsers(nil, nil)
	a.obscura = o
	_, _, err := a.open(context.Background(), "img")
	if !errors.Is(err, errBrowserUnavailable) || !strings.Contains(err.Error(), "public-only egress requires") {
		t.Fatalf("err = %v", err)
	}
	if a.count() != 0 {
		t.Fatal("a refused open must not leave a session")
	}
	a.life.mu.Lock()
	defer a.life.mu.Unlock()
	if len(a.life.live) != 0 {
		t.Fatal("a refused open must free its slot")
	}
}

func TestObscuraSessions_IdleExpiryRemovesContainer(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, mgr := newTestObscura(t, srv)
	a := newAgentBrowsers(nil, nil)
	a.obscura = o
	a.life = newSandboxSessions(50*time.Millisecond, maxBrowserSessions, a.release)

	s, done, err := a.open(context.Background(), "img")
	if err != nil {
		t.Fatal(err)
	}
	if s.backend != "obscura" {
		t.Fatalf("session backend = %q", s.backend)
	}
	done()
	deadline := time.Now().Add(5 * time.Second)
	for rt.CancelCallCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if rt.CancelCallCount() != 1 || mgr.ActiveCount() != 0 || a.count() != 0 {
		t.Fatalf("after idle expiry: removed=%d execs=%d sessions=%d", rt.CancelCallCount(), mgr.ActiveCount(), a.count())
	}
	if _, _, err := a.acquire(s.id); err == nil {
		t.Fatal("an expired session must be gone")
	}
}

func TestObscuraSessions_ShutdownRemovesContainers(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	a := newAgentBrowsers(nil, nil)
	a.obscura = o
	for range 2 {
		_, done, err := a.open(context.Background(), "img")
		if err != nil {
			t.Fatal(err)
		}
		done()
	}
	a.shutdown()
	if rt.CancelCallCount() != 2 {
		t.Fatalf("worker shutdown removed %d of 2 session containers", rt.CancelCallCount())
	}
	if _, _, err := a.open(context.Background(), "img"); err == nil {
		t.Fatal("no session may open after shutdown")
	}
	if rt.CancelCallCount() != 2 || rt.CreateCallCount() != 2 {
		t.Fatal("open after shutdown must not start a container")
	}
}

// recordingLog captures the manager's log lines.
type recordingLog struct {
	mu    sync.Mutex
	lines []string
}

func (r *recordingLog) add(msg string, args ...any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lines = append(r.lines, fmt.Sprintf(msg, args...))
}
func (r *recordingLog) Info(msg string, args ...any)  { r.add(msg, args...) }
func (r *recordingLog) Error(msg string, args ...any) { r.add(msg, args...) }
func (r *recordingLog) ErrorE(msg string, err error)  { r.add("%s: %v", msg, err) }

// The session id is the session's only credential: it must not reach a log
// line, nor the container's labels, env or argv (docker inspect, docker ps).
func TestObscuraBackend_SessionIDNeverLeaks(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, mgr := newTestObscura(t, srv)
	mlog := &recordingLog{}
	mgr.SetLogger(mlog)
	events := make(chan TuiEvent, 64)
	a := newAgentBrowsers(NewTuiLogger(events, "test"), nil)
	a.obscura = o
	s, done, err := a.open(context.Background(), "img")
	if err != nil {
		t.Fatal(err)
	}
	done()
	a.shutdown()
	close(events)

	if tag := browserSessionTag(s.id); !regexp.MustCompile(`^browser-[0-9a-f]{12}$`).MatchString(tag) || strings.Contains(tag, strings.TrimPrefix(s.id, "b-")[:12]) {
		t.Fatalf("tag %q must be a short hash, not a prefix of the id", tag)
	}
	spec := rt.CreateSpecs[0]
	var exposed []string
	exposed = append(exposed, spec.JobID, spec.Tool, spec.TraceID, spec.ExecID)
	exposed = append(exposed, spec.Env...)
	exposed = append(exposed, spec.Entrypoint...)
	for k, v := range spec.Labels {
		exposed = append(exposed, k, v)
	}
	exposed = append(exposed, mlog.lines...)
	for e := range events {
		exposed = append(exposed, e.Message, e.JobID, e.Command)
	}
	for _, v := range exposed {
		if strings.Contains(v, strings.TrimPrefix(s.id, "b-")) {
			t.Errorf("session id exposed in %q", v)
		}
	}
}

// A container that dies (crash, OOM, docker kill) frees its session at once,
// not after the idle TTL: slot, execution and container.
func TestObscuraSessions_CrashFreesSessionPromptly(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, mgr := newTestObscura(t, srv)
	a := newAgentBrowsers(nil, nil)
	a.obscura = o
	s, done, err := a.open(context.Background(), "img")
	if err != nil {
		t.Fatal(err)
	}
	done()
	srv.crash()
	deadline := time.Now().Add(5 * time.Second)
	freed := func() bool {
		a.life.mu.Lock()
		live := len(a.life.live)
		a.life.mu.Unlock()
		return live == 0 && a.count() == 0 && rt.CancelCallCount() == 1 && mgr.ActiveCount() == 0
	}
	for !freed() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !freed() {
		t.Fatalf("after the container died: sessions=%d removed=%d execs=%d", a.count(), rt.CancelCallCount(), mgr.ActiveCount())
	}
	if _, _, err := a.acquire(s.id); err == nil {
		t.Fatal("a dead session must be gone")
	}
}

// A dead session dropped twice (the watcher and open's own check both see
// it) keeps its slot until the command holding it ends: the second drop
// finds no session and must not free the slot under the first.
func TestObscuraSessions_DoubleDropKeepsSlotWhileHeld(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, _, _ := newTestObscura(t, srv)
	a := newAgentBrowsers(nil, nil)
	a.obscura = o
	t.Cleanup(a.shutdown)
	s, done, err := a.open(context.Background(), "img")
	if err != nil {
		t.Fatal(err)
	}
	first := make(chan struct{})
	go func() { a.drop(s.id); close(first) }()
	deadline := time.Now().Add(5 * time.Second)
	for a.count() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	a.drop(s.id) // finds nothing: the first drop took it and waits for s.mu
	a.life.mu.Lock()
	_, held := a.life.live[s.id]
	a.life.mu.Unlock()
	if !held {
		t.Fatal("the second drop freed the slot while the open command still holds the session")
	}
	done()
	<-first
	a.life.mu.Lock()
	_, held = a.life.live[s.id]
	a.life.mu.Unlock()
	if held {
		t.Fatal("the slot must be free once the first drop finished")
	}
}

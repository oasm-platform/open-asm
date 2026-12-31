package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/docker/docker/client"
)

// sandboxEngine: a fake engine; exec attach hangs like a running command.
type sandboxEngine struct {
	mu          sync.Mutex
	live        map[string]bool
	n           int
	byName      bool // containers are known by the name of the create call
	failDeletes int
	deletes     int
	onCreate    func(*http.Request)
}

func (e *sandboxEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/v1.44")
	w.Header().Set("Content-Type", "application/json")
	switch {
	case strings.HasPrefix(path, "/images/"):
		fmt.Fprint(w, `{"Id":"sha256:abc"}`)
	case path == "/containers/create":
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		e.mu.Lock()
		e.n++
		id := fmt.Sprintf("sb%d", e.n)
		if e.byName {
			id = r.URL.Query().Get("name")
		}
		e.live[id] = true
		e.mu.Unlock()
		if e.onCreate != nil {
			e.onCreate(r)
		}
		w.WriteHeader(201)
		fmt.Fprintf(w, `{"Id":%q}`, id)
	case strings.HasSuffix(path, "/start") && strings.HasPrefix(path, "/containers/"):
		w.WriteHeader(204)
	case strings.HasSuffix(path, "/exec"):
		w.WriteHeader(201)
		fmt.Fprint(w, `{"Id":"x1"}`)
	case path == "/exec/x1/start":
		c, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		fmt.Fprint(c, "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
		_, _ = c.Write([]byte{1, 0, 0, 0, 0, 0, 0, 3, 'h', 'i', '\n'})
		buf := make([]byte, 1)
		_, _ = c.Read(buf)
		c.Close()
	case r.Method == http.MethodDelete:
		e.mu.Lock()
		defer e.mu.Unlock()
		e.deletes++
		if e.failDeletes > 0 {
			e.failDeletes--
			w.WriteHeader(500)
			fmt.Fprint(w, `{"message":"driver busy"}`)
			return
		}
		id := strings.TrimPrefix(path, "/containers/")
		if !e.live[id] {
			w.WriteHeader(404)
			return
		}
		delete(e.live, id)
		w.WriteHeader(204)
	default:
		w.WriteHeader(404)
	}
}

func newFakeSandbox(t *testing.T, e *sandboxEngine) *AgentSandbox {
	ts := httptest.NewServer(e)
	t.Cleanup(ts.Close)
	cli, err := client.NewClientWithOpts(client.WithHost("tcp://"+strings.TrimPrefix(ts.URL, "http://")), client.WithVersion("1.44"))
	if err != nil {
		t.Fatal(err)
	}
	return &AgentSandbox{cli: cli, image: "img", toolsTarget: "/t", ownerID: func() string { return "o" }, sessions: map[string]*sandboxSession{}}
}

func (e *sandboxEngine) liveCount() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.live)
}

func waitNoSandbox(t *testing.T, e *sandboxEngine) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); e.liveCount() > 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d sandbox containers left behind", e.liveCount())
		}
	}
}

// The command would run on, with network access, in a container nobody knows.
func TestSandboxRefusedRemovalIsRetried(t *testing.T) {
	defer func(d time.Duration) { sandboxRemoveRetry = d }(sandboxRemoveRetry)
	sandboxRemoveRetry = 20 * time.Millisecond
	e := &sandboxEngine{live: map[string]bool{}, failDeletes: 2}
	s := newFakeSandbox(t, e)
	ctx, cancel := context.WithCancel(context.Background())
	_, err := s.Exec(ctx, "s1", "sleep 1000", func([]byte) error { time.Sleep(50 * time.Millisecond); cancel(); return nil })
	if err == nil {
		t.Fatal("a cancelled command must fail")
	}
	waitNoSandbox(t, e)
}

func TestSandboxCancelledCreateLeavesNothing(t *testing.T) {
	e := &sandboxEngine{live: map[string]bool{}, byName: true}
	s := newFakeSandbox(t, e)
	ctx, cancel := context.WithCancel(context.Background())
	e.onCreate = func(r *http.Request) { cancel(); <-r.Context().Done() }
	if _, err := s.Exec(ctx, "s1", "id", func([]byte) error { return nil }); err == nil {
		t.Fatal("a cancelled create must fail")
	}
	waitNoSandbox(t, e)
}

// A clear refusal made no container: the job must not wait for one to show up.
func TestRefusedCreateReturnsAtOnce(t *testing.T) {
	e := &createEngine{labels: map[string]map[string]string{}}
	e.onCreate = func(*http.Request) int { return http.StatusBadRequest }
	r := newCreateRuntime(t, e)
	at := time.Now()
	if _, err := r.Create(context.Background(), createSpec, RuntimeOpts{}); err == nil {
		t.Fatal("the create must fail")
	}
	if took := time.Since(at); took >= failedCreateRetryDelay {
		t.Fatalf("took %s", took)
	}
}

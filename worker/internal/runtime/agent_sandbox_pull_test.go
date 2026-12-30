package runtime

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/docker/docker/client"
)

// pullEngine lacks the sandbox image until a pull ends (release closed)
// and refuses bind mounts when noBind is set.
type pullEngine struct {
	release chan struct{}
	pulled  atomic.Bool
	pulls   atomic.Int32
	creates atomic.Int32
	noBind  bool
}

func (e *pullEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch {
	case strings.HasSuffix(path, "/_ping"):
	case strings.HasSuffix(path, "/images/create"):
		e.pulls.Add(1)
		select {
		case <-e.release:
			e.pulled.Store(true)
		case <-r.Context().Done():
		}
	case strings.Contains(path, "/images/"):
		if !e.pulled.Load() {
			http.Error(w, `{"message":"No such image"}`, http.StatusNotFound)
			return
		}
		fmt.Fprint(w, `{"Id":"sha256:abc"}`)
	case strings.HasSuffix(path, "/containers/create"):
		e.creates.Add(1)
		body := make([]byte, 64<<10)
		n, _ := r.Body.Read(body)
		if e.noBind && strings.Contains(string(body[:n]), `"Type":"bind"`) {
			http.Error(w, `{"message":"invalid mount config for type \"bind\": bind source path does not exist: /tools"}`, http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, `{"Id":"c1"}`)
	case strings.HasSuffix(path, "/start"):
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func newPullTestSandbox(t *testing.T, e *pullEngine, toolsSource string) *AgentSandbox {
	t.Helper()
	ts := httptest.NewServer(e)
	t.Cleanup(ts.Close)
	cli, err := client.NewClientWithOpts(client.WithHost(ts.URL), client.WithVersion("1.44"))
	if err != nil {
		t.Fatal(err)
	}
	sb, err := NewAgentSandbox(context.Background(), NewDockerRuntimeWithClient(cli, "", ""), AgentSandboxOptions{ToolPath: "/tools", ToolsSource: toolsSource})
	if err != nil {
		t.Fatal(err)
	}
	return sb
}

// A command must not hang on a cold pull longer than core waits for it, and
// giving up on it must not give up the pull.
func TestSandboxCommandDoesNotWaitOutAColdPull(t *testing.T) {
	old := sandboxPullWait
	sandboxPullWait = 50 * time.Millisecond
	t.Cleanup(func() { sandboxPullWait = old })
	e := &pullEngine{release: make(chan struct{})}
	sb := newPullTestSandbox(t, e, "")

	for i := range 3 {
		if _, err := sb.ensure(context.Background(), fmt.Sprint("s", i)); !errors.Is(err, errSandboxImagePulling) {
			t.Fatalf("command %d during the pull: err = %v, want a retryable one", i, err)
		}
	}
	close(e.release)
	deadline := time.Now().Add(2 * time.Second)
	for !e.pulled.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if _, err := sb.ensure(context.Background(), "after"); err != nil {
		t.Fatalf("command after the pull: %v", err)
	}
	if n := e.pulls.Load(); n != 1 {
		t.Fatalf("%d pulls, want the commands to share one", n)
	}
}

// The engine may not see the worker's tool path (a remote engine, a container
// that cannot find itself). The tools are optional, the sandbox is not.
func TestSandboxRunsWithoutADetectedToolsMountTheEngineCannotUse(t *testing.T) {
	e := &pullEngine{noBind: true}
	e.pulled.Store(true)
	sb := newPullTestSandbox(t, e, "")
	for i := range 2 {
		if _, err := sb.ensure(context.Background(), fmt.Sprint("s", i)); err != nil {
			t.Fatalf("command %d: %v", i, err)
		}
	}
	if n := e.creates.Load(); n != 3 {
		t.Errorf("%d creates, want one refused and then one per session", n)
	}

	// Set by the operator: a wrong value is reported, not dropped.
	sb = newPullTestSandbox(t, e, "/wrong")
	if _, err := sb.ensure(context.Background(), "s"); err == nil || !strings.Contains(err.Error(), "bind source path does not exist") {
		t.Fatalf("configured tools source: err = %v, want the engine's refusal", err)
	}
}

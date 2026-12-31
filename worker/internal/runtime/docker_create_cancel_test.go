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

	"github.com/docker/docker/client"
)

// createEngine is a fake engine that records created and removed containers.
type createEngine struct {
	mu      sync.Mutex
	labels  map[string]map[string]string // container name → labels
	removed []string
	// onCreate answers POST /containers/create with the status code; a
	// container is recorded only for 201.
	onCreate func(r *http.Request) int
	// failRemovals answers that many removals with an error.
	failRemovals int
}

func (e *createEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/v1.44")
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodGet && strings.HasPrefix(path, "/images/"):
		fmt.Fprint(w, `{"Id":"sha256:abc123"}`)
	case r.Method == http.MethodPost && path == "/containers/create":
		var body struct{ Labels map[string]string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		name := r.URL.Query().Get("name")
		status := e.onCreate(r)
		if status == http.StatusCreated {
			e.mu.Lock()
			e.labels[name] = body.Labels
			e.mu.Unlock()
		}
		// A cancelled request: the daemon created the container anyway.
		if r.Context().Err() != nil {
			e.mu.Lock()
			e.labels[name] = body.Labels
			e.mu.Unlock()
			return
		}
		w.WriteHeader(status)
		fmt.Fprint(w, `{"Id":"c1","message":"create failed"}`)
	case r.Method == http.MethodGet && strings.HasPrefix(path, "/containers/"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/json")
		e.mu.Lock()
		labels, ok := e.labels[name]
		e.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"message":"No such container"}`)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"Id": "id-" + name, "Config": map[string]any{"Labels": labels}})
	case r.Method == http.MethodDelete:
		e.mu.Lock()
		if e.failRemovals > 0 {
			e.failRemovals--
			e.mu.Unlock()
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		e.removed = append(e.removed, strings.TrimPrefix(path, "/containers/")+"?force="+r.URL.Query().Get("force"))
		e.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func newCreateRuntime(t *testing.T, e *createEngine) *DockerRuntime {
	t.Helper()
	ts := httptest.NewServer(e)
	t.Cleanup(ts.Close)
	cli, err := client.NewClientWithOpts(client.WithHost(ts.URL), client.WithVersion("1.44"))
	if err != nil {
		t.Fatalf("docker client: %v", err)
	}
	return NewDockerRuntimeWithClient(cli, "172.18.0.3:50051", "tok")
}

var createSpec = JobSpec{Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1.0", JobID: "job-1"}

// The daemon may finish a create whose request was cancelled: the container
// must not be left behind.
func TestCreateRemovesTheContainerOfACancelledCreate(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	e := &createEngine{labels: map[string]map[string]string{}}
	e.onCreate = func(r *http.Request) int {
		cancel()
		<-r.Context().Done()
		return 0
	}
	r := newCreateRuntime(t, e)

	if _, err := r.Create(ctx, createSpec, RuntimeOpts{}); err == nil {
		t.Fatal("Create of a cancelled ctx succeeded")
	}

	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.labels) != 1 || len(e.removed) != 1 {
		t.Fatalf("created=%d removed=%v, want the one container removed", len(e.labels), e.removed)
	}
	for name := range e.labels {
		if want := "id-" + name + "?force=1"; e.removed[0] != want {
			t.Fatalf("removed %q, want %q", e.removed[0], want)
		}
	}
}

// The answer to a create can be lost with the container made. When it cannot be
// removed either, Create hands it back and a later Cleanup removes it.
func TestCreateHandsBackAContainerItCouldNotRemove(t *testing.T) {
	e := &createEngine{labels: map[string]map[string]string{}, failRemovals: failedCreateChecks}
	e.onCreate = func(r *http.Request) int { return http.StatusCreated }
	lost := true
	engine := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if lost && strings.HasSuffix(r.URL.Path, "/containers/create") {
			lost = false
			e.ServeHTTP(httptest.NewRecorder(), r)
			panic(http.ErrAbortHandler)
		}
		e.ServeHTTP(w, r)
	})
	ts := httptest.NewServer(engine)
	t.Cleanup(ts.Close)
	cli, err := client.NewClientWithOpts(client.WithHost(ts.URL), client.WithVersion("1.44"))
	if err != nil {
		t.Fatal(err)
	}
	r := NewDockerRuntimeWithClient(cli, "172.18.0.3:50051", "tok")

	h, err := r.Create(context.Background(), createSpec, RuntimeOpts{})
	if err == nil {
		t.Fatal("Create with a lost answer succeeded")
	}
	if h.ID == "" || len(e.removed) != 0 {
		t.Fatalf("handle %+v, removed %v, want the container handed back", h, e.removed)
	}
	e.failRemovals = 0
	if err := r.Cleanup(context.Background(), h); err != nil || len(e.removed) != 1 {
		t.Fatalf("Cleanup of the handle: err=%v removed=%v", err, e.removed)
	}
}

// A container this call did not create is never removed, even when it holds
// the name and the ctx ends while the engine answers.
func TestCreateKeepsAContainerItDidNotCreate(t *testing.T) {
	for name, cancelled := range map[string]bool{"name conflict": false, "cancelled during a conflict": true} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			e := &createEngine{labels: map[string]map[string]string{}}
			e.onCreate = func(r *http.Request) int {
				e.mu.Lock()
				// The foreign container holding the requested name.
				e.labels[r.URL.Query().Get("name")] = map[string]string{"oasm-managed": "true", "exec_id": "exec-1"}
				e.mu.Unlock()
				if cancelled {
					cancel()
					<-r.Context().Done()
					// Keep the foreign labels: the handler must not overwrite them.
					panic(http.ErrAbortHandler)
				}
				return http.StatusConflict
			}
			r := newCreateRuntime(t, e)

			if _, err := r.Create(ctx, createSpec, RuntimeOpts{}); err == nil {
				t.Fatal("Create succeeded")
			}

			e.mu.Lock()
			defer e.mu.Unlock()
			if len(e.removed) != 0 {
				t.Fatalf("removed %v, a container it did not create", e.removed)
			}
		})
	}
}

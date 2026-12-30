package worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"oasm-worker/internal/config"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
	workerspb "oasm-worker/internal/gen/workers"
)

// startCore is the core-api a whole worker (Start) talks to.
type startCore struct {
	testJobsServer
	workerspb.UnimplementedWorkersServiceServer

	mu     sync.Mutex
	queue  []*pb.Job
	states []workerspb.WorkerRuntimeState
	claims int
}

func (c *startCore) Join(context.Context, *workerspb.JoinRequest) (*workerspb.JoinResponse, error) {
	return &workerspb.JoinResponse{WorkerId: "w1", WorkerToken: "tok"}, nil
}

func (c *startCore) Alive(_ *workerspb.AliveRequest, s grpc.ServerStreamingServer[workerspb.AliveResponse]) error {
	_ = s.Send(&workerspb.AliveResponse{})
	<-s.Context().Done()
	return nil
}

func (c *startCore) WorkerTelemetry(_ context.Context, r *workerspb.WorkerTelemetryRequest) (*workerspb.WorkerTelemetryResponse, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.states = append(c.states, r.GetState())
	return &workerspb.WorkerTelemetryResponse{}, nil
}

func (c *startCore) NextBatch(_ context.Context, r *pb.NextBatchRequest) (*pb.JobList, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.claims++
	var jobs, rest []*pb.Job
	for _, j := range c.queue {
		if len(jobs) < int(r.GetLimit()) && !slices.Contains(r.GetSkipTools(), j.Tool) {
			jobs = append(jobs, j)
		} else {
			rest = append(rest, j)
		}
	}
	c.queue = rest
	return &pb.JobList{Values: jobs}, nil
}

func (c *startCore) enqueue(ids ...string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, id := range ids {
		c.queue = append(c.queue, &pb.Job{Id: id, Tool: id, Image: "ghcr.io/open-asm/" + id + ":1", Category: "vulnerabilities"})
	}
}

func (c *startCore) claimCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.claims
}

func (c *startCore) lastState() workerspb.WorkerRuntimeState {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.states) == 0 {
		return 0
	}
	return c.states[len(c.states)-1]
}

// startEngine is a Docker engine whose containers run connector: a function
// that gets the container's environment and a context that ends with it.
type startEngine struct {
	connector func(ctx context.Context, env map[string]string)

	before     func(*http.Request) // sees every request first
	logs       http.HandlerFunc    // answers container log requests; nil = default
	mu         sync.Mutex
	down       bool
	noQuota    bool
	next       int
	created    int
	containers map[string]*engineContainer
}

type engineContainer struct {
	labels map[string]string
	env    map[string]string
	quota  int64
	ctx    context.Context
	kill   context.CancelFunc
	exited bool // its process ended
}

func (e *startEngine) setDown(down bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.down = down
}

func (e *startEngine) list() []*engineContainer {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []*engineContainer
	for _, c := range e.containers {
		out = append(out, c)
	}
	return out
}

func (e *startEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if e.before != nil {
		e.before(r)
	}
	if e.logs != nil && strings.HasSuffix(r.URL.Path, "/logs") {
		e.logs(w, r)
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.down {
		panic(http.ErrAbortHandler)
	}
	path := r.URL.Path
	if strings.HasPrefix(path, "/v1.") {
		path = path[strings.Index(path[1:], "/")+1:]
	}
	reply := func(code int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(body)
	}
	w.Header().Set("Api-Version", "1.44")
	parts := strings.Split(strings.Trim(path, "/"), "/")
	switch {
	case path == "/_ping":
		w.WriteHeader(http.StatusOK)
	case path == "/info":
		reply(http.StatusOK, map[string]any{"CpuCfsQuota": !e.noQuota})
	case parts[0] == "images":
		reply(http.StatusOK, map[string]any{"Id": "sha256:1"})
	case path == "/containers/create":
		var body struct {
			Env        []string
			Labels     map[string]string
			HostConfig struct{ NanoCpus int64 }
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		e.next++
		e.created++
		c := &engineContainer{labels: body.Labels, env: map[string]string{}, quota: body.HostConfig.NanoCpus}
		for _, kv := range body.Env {
			k, v, _ := strings.Cut(kv, "=")
			c.env[k] = v
		}
		id := fmt.Sprintf("c%d", e.next)
		e.containers[id] = c
		reply(http.StatusCreated, map[string]any{"Id": id})
	case path == "/containers/json":
		out := []map[string]any{}
		for id, c := range e.containers {
			out = append(out, map[string]any{"Id": id, "Labels": c.labels, "State": "running"})
		}
		reply(http.StatusOK, out)
	case parts[0] == "containers" && e.containers[parts[1]] == nil:
		reply(http.StatusNotFound, map[string]any{"message": "no such container"})
	case parts[0] == "containers" && r.Method == http.MethodDelete:
		if c := e.containers[parts[1]]; c.kill != nil {
			c.kill()
		}
		delete(e.containers, parts[1])
		w.WriteHeader(http.StatusNoContent)
	case parts[0] == "containers" && parts[2] == "start":
		if c := e.containers[parts[1]]; c.ctx == nil {
			c.ctx, c.kill = context.WithCancel(context.Background())
			go func() {
				e.connector(c.ctx, c.env)
				e.mu.Lock()
				defer e.mu.Unlock()
				c.exited = true
			}()
		}
		w.WriteHeader(http.StatusNoContent)
	case parts[0] == "containers" && parts[2] == "json":
		c := e.containers[parts[1]]
		reply(http.StatusOK, map[string]any{"Id": parts[1], "State": map[string]any{"Running": c.ctx != nil && !c.exited}, "Config": map[string]any{"Labels": c.labels}})
	default: // logs, stop
		w.WriteHeader(http.StatusOK)
	}
}

// fakeConnector registers with the worker and hands every ExecuteJob to run,
// until its container is killed.
func fakeConnector(run func(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob)) func(context.Context, map[string]string) {
	return func(ctx context.Context, env map[string]string) {
		conn, err := grpc.NewClient(env["WORKER_GRPC_ADDR"], grpc.WithTransportCredentials(insecure.NewCredentials()))
		if err != nil {
			return
		}
		defer conn.Close()
		stream, err := connectorpb.NewConnectorServiceClient(conn).Connect(ctx)
		if err != nil {
			return
		}
		_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Register{
			Register: &connectorpb.Register{ExecutionId: env["EXECUTION_ID"], Token: env["WORKER_TOKEN"]},
		}})
		for {
			msg, err := stream.Recv()
			if err != nil {
				return
			}
			if job := msg.GetExecute(); job != nil {
				run(stream, job)
			}
		}
	}
}

func sendFinding(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
	_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Result{
		Result: &connectorpb.Result{ExecutionId: job.ExecutionId, Findings: []*connectorpb.Finding{{Name: job.JobId}}},
	}})
}

func sendDone(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
	_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Done{
		Done: &connectorpb.Done{ExecutionId: job.ExecutionId},
	}})
}

// startWorker runs Start against core and engine. stop ends it like a signal
// and returns how long it took.
func startWorker(t *testing.T, core *startCore, engine *startEngine, configure func(*config.Config)) (stop func() time.Duration) {
	t.Helper()
	resetWorkerGlobals()
	dir := t.TempDir()
	t.Setenv("WORKER_TOKEN_FILE", filepath.Join(dir, ".worker-token"))

	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer(grpc.MaxRecvMsgSize(64 << 20)) // as core-api
	workerspb.RegisterWorkersServiceServer(srv, core)
	pb.RegisterJobsRegistryServiceServer(srv, core)
	go func() { _ = srv.Serve(lis) }()
	t.Cleanup(srv.Stop)

	if engine.containers == nil {
		engine.containers = map[string]*engineContainer{}
	}
	docker := httptest.NewServer(engine)
	t.Cleanup(docker.Close)
	t.Setenv("DOCKER_HOST", "")
	t.Setenv("WORKER_DOCKER_HOST", "tcp://"+docker.Listener.Addr().String())

	detect := detectResources
	t.Cleanup(func() { detectResources = detect })
	detectResources = func() (int, uint64) { return 4, 16 << 30 } // room for 6 default jobs

	cfg := &config.Config{
		ApiKey: "key", GrpcHost: "127.0.0.1", GrpcPort: lis.Addr().(*net.TCPAddr).Port, Mode: "node", MaxConcurrency: 4,
		WorkspaceRoot: filepath.Join(dir, "ws"), ToolPath: filepath.Join(dir, "tools"),
		ConnectorAddr: "127.0.0.1", EgressProxy: "off",
		PoolEnabled: true, ConnectorIdleTimeout: 60, MaxReplicasPerImage: 1, MaxJobsPerContainer: 1,
	}
	if configure != nil {
		configure(cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Start(ctx, cfg, nil)
	}()
	var once sync.Once
	stop = func() (took time.Duration) {
		once.Do(func() {
			start := time.Now()
			cancel()
			select {
			case <-done:
			case <-time.After(30 * time.Second):
				t.Error("the worker never stopped")
			}
			took = time.Since(start)
		})
		return took
	}
	t.Cleanup(func() { stop() })
	return stop
}

// A stop lets a job that is about to finish report its result, does not report
// the one it cuts off, and leaves no container behind, all before Docker's
// 10 seconds are over.
func TestStoppingWorkerLeavesNothingBehind(t *testing.T) {
	for name, pooled := range map[string]bool{"warm pool": true, "one per execution": false} {
		t.Run(name, func(t *testing.T) {
			core := &startCore{}
			running := make(chan string, 8)
			finish := make(chan struct{})
			engine := &startEngine{connector: fakeConnector(func(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
				sendFinding(stream, job)
				running <- job.JobId
				switch job.JobId {
				case "idle":
					sendDone(stream, job)
				case "finishing":
					<-finish
					sendDone(stream, job)
				}
			})}
			stop := startWorker(t, core, engine, func(c *config.Config) { c.PoolEnabled = pooled })
			core.enqueue("idle", "finishing", "hanging")
			for range 3 {
				select {
				case <-running:
				case <-time.After(20 * time.Second):
					t.Fatal("the jobs never started")
				}
			}
			waitFor(t, 10*time.Second, func() bool { return len(core.getResults()) == 1 })

			time.AfterFunc(500*time.Millisecond, func() { close(finish) })
			if took := stop(); took > 9*time.Second {
				t.Fatalf("stopping took %s, Docker kills the worker after 10s", took)
			}
			if left := engine.list(); len(left) != 0 {
				t.Fatalf("%d containers outlived the worker", len(left))
			}
			got := map[string]bool{}
			for _, r := range core.getResults() {
				got[r.jobID] = !r.isError && r.partialReason == ""
			}
			if len(got) != 2 || !got["idle"] || !got["finishing"] {
				t.Fatalf("reported (complete=true): %v, want idle and finishing only", got)
			}
			if s := core.lastState(); s != workerspb.WorkerRuntimeState_WORKER_RUNTIME_STATE_DRAINING {
				t.Fatalf("last reported state %v, want DRAINING", s)
			}
		})
	}
}

func instantScan(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
	sendFinding(stream, job)
	sendDone(stream, job)
}

// Without an engine every claimed job would fail, so none is claimed. Once it
// is there the worker catches up on what startup could not do: the previous
// run's containers and the check for CPU limits.
func TestWorkerClaimsNothingWhileTheEngineIsDown(t *testing.T) {
	defer func(d time.Duration) { engineCheckInterval = d }(engineCheckInterval)
	engineCheckInterval = 50 * time.Millisecond

	for name, pooled := range map[string]bool{"warm pool": true, "one per execution": false} {
		t.Run(name, func(t *testing.T) {
			core := &startCore{}
			core.enqueue("first")
			sum := sha256.Sum256([]byte("tok:tok"))
			engine := &startEngine{down: true, noQuota: true, connector: fakeConnector(instantScan), containers: map[string]*engineContainer{
				"orphan": {labels: map[string]string{"oasm-managed": "true", "oasm.worker_id": hex.EncodeToString(sum[:])[:16]}},
			}}
			startWorker(t, core, engine, func(c *config.Config) {
				c.PoolEnabled = pooled
				if err := os.WriteFile(os.Getenv("WORKER_TOKEN_FILE"), []byte("tok"), 0o600); err != nil {
					t.Fatal(err)
				}
			})
			waitFor(t, 5*time.Second, func() bool {
				return core.lastState() == workerspb.WorkerRuntimeState_WORKER_RUNTIME_STATE_DEGRADED
			})
			time.Sleep(500 * time.Millisecond)
			if n := core.claimCount(); n != 0 {
				t.Fatalf("%d claims without an engine", n)
			}

			engine.setDown(false)
			waitFor(t, 10*time.Second, func() bool { return len(core.getResults()) == 1 })
			if core.getResults()[0].isError {
				t.Fatalf("the job failed: %+v", core.getResults()[0])
			}
			engine.mu.Lock()
			_, orphan := engine.containers["orphan"]
			for id, c := range engine.containers {
				if id != "orphan" && c.quota != 0 {
					t.Errorf("container %s has a CPU limit the engine does not support", id)
				}
			}
			engine.mu.Unlock()
			if orphan {
				t.Fatal("the previous run's container is still there")
			}

			// Lost again: the jobs wait in core.
			engine.setDown(true)
			claims := core.claimCount()
			core.enqueue("second", "third")
			time.Sleep(500 * time.Millisecond)
			if n := core.claimCount(); n > claims+1 {
				t.Fatalf("%d claims after the engine was lost", n-claims)
			}
			engine.setDown(false)
			waitFor(t, 10*time.Second, func() bool { return len(core.getResults()) == 3 })
			for _, r := range core.getResults() {
				if r.isError {
					t.Fatalf("%s failed: %s", r.jobID, r.raw)
				}
			}
		})
	}
}

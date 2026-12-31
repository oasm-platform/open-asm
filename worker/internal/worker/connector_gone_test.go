package worker

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/docker/docker/errdefs"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"oasm-worker/internal/config"
	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/runtime"
)

// A connector can register and die before the job is routed to it. Nothing then
// ends the job but the health check, which finds the container gone.
func TestConnectorThatDiesAtOnceFailsTheJobSoon(t *testing.T) {
	defer func(h, c time.Duration) { healthPollInterval, connectorConnectTimeout = h, c }(healthPollInterval, connectorConnectTimeout)
	healthPollInterval, connectorConnectTimeout = 100*time.Millisecond, time.Minute
	core := &startCore{}
	engine := &startEngine{connector: func(ctx context.Context, env map[string]string) {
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
			Register: &connectorpb.Register{ExecutionId: env["EXECUTION_ID"], Token: env["WORKER_TOKEN"]}}})
		_, _ = stream.Recv() // the ack
	}}
	for i := range 40 {
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("j%d", i), Tool: "x", WorkspaceId: "ws", Image: fmt.Sprintf("ghcr.io/open-asm/x%d:1", i), Category: "vulnerabilities"})
	}
	startWorker(t, core, engine, func(c *config.Config) {
		c.MaxConcurrency = 0
		detectResources = func() (int, uint64) { return 32, 64 << 30 }
		imageBackoff = execution.NewImageBackoffWithSchedule(time.Millisecond, time.Millisecond)
	})
	waitFor(t, 15*time.Second, func() bool { return len(core.getResults()) == 40 })
}

// The container can end while a slow engine still answers a health check: the
// findings that came meanwhile, more than resultCh holds, must not be lost.
func TestResultsSurviveAContainerThatIsGone(t *testing.T) {
	defer func(h time.Duration) { healthPollInterval = h }(healthPollInterval)
	healthPollInterval = 300 * time.Millisecond
	const findings = 40
	for _, how := range []string{"removed", "exited", "exited after Done"} {
		t.Run(how, func(t *testing.T) {
			core := &startCore{queue: []*pb.Job{{Id: "j", Tool: "n", Image: "ghcr.io/open-asm/n:1", Category: "vulnerabilities"}}}
			inspecting := make(chan struct{})
			var running, once atomic.Bool
			engine := &startEngine{}
			engine.connector = fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, j *connectorpb.ExecuteJob) {
				running.Store(true)
				<-inspecting
				for range findings {
					sendFinding(s, j)
				}
				if how == "exited after Done" {
					sendDone(s, j)
				}
				time.Sleep(100 * time.Millisecond)
				engine.mu.Lock()
				defer engine.mu.Unlock()
				for id, c := range engine.containers {
					c.kill()
					c.exited = true
					if how == "removed" {
						delete(engine.containers, id)
					}
				}
			})
			engine.before = func(r *http.Request) {
				if running.Load() && strings.HasSuffix(r.URL.Path, "/json") && strings.Contains(r.URL.Path, "/containers/c") && once.CompareAndSwap(false, true) {
					close(inspecting)
					time.Sleep(time.Second)
				}
			}
			startWorker(t, core, engine, nil)
			waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == 1 })
			r := core.getResults()[0]
			if partial := how != "exited after Done"; r.isError || len(r.vulns) != findings || (r.partialReason != "") != partial {
				t.Errorf("isError=%v findings=%d partial=%q raw=%q", r.isError, len(r.vulns), r.partialReason, r.raw)
			}
		})
	}
}

// goneRuntime answers a health check only after the container was removed.
type goneRuntime struct{ *runtime.FakeRuntime }

func (goneRuntime) Inspect(context.Context, runtime.Handle) (runtime.InspectResult, error) {
	time.Sleep(500 * time.Millisecond)
	return runtime.InspectResult{}, errdefs.NotFound(errors.New("no such container"))
}

func TestTimeLimitIsReportedWhenTheContainerIsGone(t *testing.T) {
	resetWorkerGlobals()
	defer func(d time.Duration) { healthPollInterval = d }(healthPollInterval)
	healthPollInterval = 50 * time.Millisecond
	client, srv, rt := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	mgr := execution.NewManager(goneRuntime{rt}, 0)
	mgr.SetPool(execution.NewPoolManager(time.Minute, 1, 1))
	mgr.SetStreamBinder(proxy)
	mgr.SetEvictor(proxy)
	wireTimeouts(mgr, proxy)
	id, err := mgr.SubmitWithTimeout(context.Background(), execution.JobSpec{Tool: "n", Image: "n:1", JobID: "j"}, 200*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	bridgeMu.Lock()
	bridge[id] = &bridgeEntry{jobID: "j", category: "vulnerabilities", image: "n:1", release: func() {}}
	bridgeMu.Unlock()
	ch := make(chan connector.ResultMsg, 16)
	proxy.Register(id, ch)
	handleConnectorResult(context.Background(), id, client, make(chan TuiEvent, 256), proxy, ch, time.Now(), time.Minute, mgr, nil)
	if raw := srv.getResults()[0].raw; !strings.Contains(raw, "time limit") {
		t.Errorf("reported %q", raw)
	}
	if ok, _ := imageBackoff.Allow("n:1"); !ok {
		t.Error("the image is held back for a time limit")
	}
}

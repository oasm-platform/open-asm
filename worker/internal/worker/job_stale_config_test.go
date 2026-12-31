package worker

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/structpb"

	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// A connector without in-band config falls back to its container's
// OASM_CONFIG: a job without a profile must not get the container of one that
// had a profile, and silently run with that.
func TestJobWithoutConfigDoesNotInheritOne(t *testing.T) {
	core := &startCore{}
	var mu sync.Mutex
	containers := 0
	containerOf := map[string]string{}
	engine := &startEngine{connector: func(ctx context.Context, env map[string]string) {
		mu.Lock()
		containers++
		container := fmt.Sprintf("container %d, env config %q", containers, env["OASM_CONFIG"])
		mu.Unlock()
		fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, j *connectorpb.ExecuteJob) {
			mu.Lock()
			containerOf[j.JobId] = container
			mu.Unlock()
			sendDone(s, j)
		})(ctx, env)
	}}
	startWorker(t, core, engine, nil)
	profile, _ := structpb.NewStruct(map[string]any{"ports": "1"})
	run := func(id string, cfg *structpb.Struct) string {
		core.mu.Lock()
		core.queue = append(core.queue, &pb.Job{Id: id, Tool: "n", Image: "ghcr.io/open-asm/n:1", Category: "ports_scanner", WorkspaceId: "w", Config: cfg})
		done := len(core.results)
		core.mu.Unlock()
		waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == done+1 })
		time.Sleep(100 * time.Millisecond) // the container goes back to the pool
		mu.Lock()
		defer mu.Unlock()
		return containerOf[id]
	}
	a, b, c, d := run("a", profile), run("b", profile), run("c", nil), run("d", nil)
	if a != b || c != d {
		t.Errorf("containers not reused: %q %q, %q %q", a, b, c, d)
	}
	if a == c {
		t.Errorf("a job without config ran in %q", c)
	}
}

package worker

import (
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"oasm-worker/internal/config"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// Jobs queued behind a scan that takes longer than the pool wait budget, but
// stays within its own time limit, wait for it.
func TestJobsWaitBehindALongScan(t *testing.T) {
	defer func(d time.Duration) { poolWaitBudget = d }(poolWaitBudget)
	poolWaitBudget = 3 * time.Second
	core := &startCore{}
	cpu, mem, secs := "500m", "512Mi", int32(1800)
	for i := range 4 {
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("j%d", i), Tool: "naabu", Image: "ghcr.io/open-asm/naabu:1", Category: "vulnerabilities", Cpu: &cpu, Memory: &mem, TimeoutSeconds: &secs})
	}
	first := true
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		if first {
			first = false
			time.Sleep(8 * time.Second)
		}
		instantScan(s, job)
	})}
	startWorker(t, core, engine, func(c *config.Config) { c.MaxConcurrency = 0 })
	waitFor(t, 30*time.Second, func() bool { return len(core.getResults()) >= 4 })
	for _, r := range core.getResults() {
		if r.isError {
			t.Errorf("%s is reported as failed: %s", r.jobID, r.raw)
		}
	}
}

// The same for a first pull: the image's only slot is taken while Docker still
// downloads it.
func TestJobsWaitBehindASlowPull(t *testing.T) {
	defer func(d time.Duration) { poolWaitBudget = d }(poolWaitBudget)
	poolWaitBudget = 3 * time.Second
	core := &startCore{}
	cpu, mem, secs := "500m", "512Mi", int32(1800)
	for i := range 3 {
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("j%d", i), Tool: "nuclei", Image: "ghcr.io/open-asm/nuclei:1", Category: "vulnerabilities", Cpu: &cpu, Memory: &mem, TimeoutSeconds: &secs})
	}
	var pulled atomic.Bool
	engine := &startEngine{connector: fakeConnector(instantScan), before: func(r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/containers/create") && !pulled.Swap(true) {
			time.Sleep(8 * time.Second)
		}
	}}
	startWorker(t, core, engine, func(c *config.Config) { c.MaxConcurrency = 0 })
	waitFor(t, 30*time.Second, func() bool { return len(core.getResults()) >= 3 })
	for _, r := range core.getResults() {
		if r.isError {
			t.Errorf("%s is reported as failed: %s", r.jobID, r.raw)
		}
	}
}

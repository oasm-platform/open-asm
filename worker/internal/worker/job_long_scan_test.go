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

// Jobs that wait for a scan of a day do not keep the worker from the jobs of
// other tools.
func TestLongScanLeavesRoomForOthers(t *testing.T) {
	defer func(d time.Duration) { poolWaitBudget = d }(poolWaitBudget)
	poolWaitBudget = 3 * time.Second
	job := func(id, tool, mem string) *pb.Job {
		cpu, secs := "500m", int32(86400)
		return &pb.Job{Id: id, Tool: tool, Image: "ghcr.io/open-asm/" + tool + ":1", Category: "vulnerabilities", Cpu: &cpu, Memory: &mem, TimeoutSeconds: &secs}
	}
	for name, tc := range map[string]struct {
		ceiling   int
		smallNode bool   // 2 CPUs, 4 GB
		tool, mem string // of the 40 jobs behind the scan
	}{
		"same image":              {0, false, "nikto", "512Mi"},
		"same image, ceiling":     {4, false, "nikto", "512Mi"},
		"too large for the rest":  {0, true, "nuclei", "4096Mi"},
		"too large, with ceiling": {3, true, "nuclei", "4096Mi"},
	} {
		t.Run(name, func(t *testing.T) {
			core := &startCore{queue: []*pb.Job{job("scan", "nikto", "512Mi")}}
			engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
				if job.Tool == "nikto" {
					<-s.Context().Done()
					return
				}
				instantScan(s, job)
			})}
			startWorker(t, core, engine, func(c *config.Config) {
				c.MaxConcurrency = tc.ceiling
				if tc.smallNode {
					detectResources = func() (int, uint64) { return 2, 4 << 30 }
				}
			})
			waitFor(t, 20*time.Second, func() bool { return len(engine.list()) == 1 })
			core.mu.Lock()
			for i := range 40 {
				core.queue = append(core.queue, job(fmt.Sprintf("j%d", i), tc.tool, tc.mem))
			}
			core.queue = append(core.queue, job("h", "httpx", "512Mi"))
			core.mu.Unlock()
			waitFor(t, 30*time.Second, func() bool { return len(core.getResults()) > 0 })
			if r := core.getResults()[0]; r.jobID != "h" || r.isError {
				t.Errorf("first result: %+v", r)
			}
			core.mu.Lock()
			defer core.mu.Unlock()
			if len(core.queue) < 20 {
				t.Errorf("the worker hoards the jobs: %d left for others", len(core.queue))
			}
		})
	}
}

// Small jobs that keep coming must not keep a large one from ever starting.
func TestLargeJobStartsUnderSteadyLoad(t *testing.T) {
	defer func(d time.Duration) { poolWaitBudget = d }(poolWaitBudget)
	poolWaitBudget = time.Second
	job := func(id, tool, mem string) *pb.Job {
		cpu, secs := "500m", int32(1800)
		return &pb.Job{Id: id, Tool: tool, Image: "ghcr.io/open-asm/" + tool + ":1", Category: "vulnerabilities", Cpu: &cpu, Memory: &mem, TimeoutSeconds: &secs}
	}
	// Of different lengths, so that they do not all end at the same time.
	small := map[string]time.Duration{"httpx": 1500 * time.Millisecond, "naabu": 1900 * time.Millisecond, "nikto": 2300 * time.Millisecond}
	core := &startCore{queue: []*pb.Job{job("s0", "httpx", "512Mi"), job("s1", "naabu", "512Mi")}}
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		time.Sleep(small[job.Tool])
		instantScan(s, job)
	})}
	startWorker(t, core, engine, func(c *config.Config) {
		c.MaxConcurrency = 0
		detectResources = func() (int, uint64) { return 2, 4 << 30 }
	})
	waitFor(t, 20*time.Second, func() bool { return len(engine.list()) == 2 })
	core.mu.Lock()
	core.queue = append(core.queue, job("large", "nuclei", "4096Mi"))
	for i := range 600 {
		core.queue = append(core.queue, job(fmt.Sprintf("j%d", i), []string{"httpx", "naabu", "nikto"}[i%3], "512Mi"))
	}
	core.mu.Unlock()
	waitFor(t, 40*time.Second, func() bool {
		for _, r := range core.getResults() {
			if r.jobID == "large" {
				return !r.isError
			}
		}
		return false
	})
}

package worker

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"oasm-worker/internal/config"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
)

func TestJobSlotsAvailable(t *testing.T) {
	room := func(total int) func(int) int { return func(running int) int { return total - running } }
	for name, tc := range map[string]struct {
		slots *jobSlots
		want  int
	}{
		"no ceiling follows the resources": {&jobSlots{fits: room(40), running: 3}, 37},
		"ceiling below the resources":      {&jobSlots{fits: room(40), running: 3, limit: 5}, 2},
		"resources below the ceiling":      {&jobSlots{fits: room(4), running: 3, limit: 50}, 1},
		"resources used up":                {&jobSlots{fits: room(2), running: 3}, 0},
		"ceiling reached":                  {&jobSlots{fits: room(40), running: 5, limit: 5}, 0},
		"stalled jobs leave their places":  {&jobSlots{fits: room(40), running: 5, limit: 5, stalled: func() int { return 2 }}, 2},
		"tiny node still takes one job":    {&jobSlots{fits: room(0)}, 1},
		"and only one":                     {&jobSlots{fits: room(0), running: 1}, 0},
		"no budget to follow":              {&jobSlots{limit: 4, running: 1}, 3},
	} {
		if got := tc.slots.Available(); got != tc.want {
			t.Errorf("%s: available = %d, want %d", name, got, tc.want)
		}
	}

	s := jobSlots{limit: 4}
	if n := s.reserve(); n != 4 || s.Running() != 4 || s.reserve() != 0 {
		t.Fatalf("reserved %d, running %d", n, s.Running())
	}
	s.release(3)
	if s.Available() != 3 {
		t.Fatalf("available = %d after giving 3 back", s.Available())
	}
}

// Without a configured ceiling the worker claims what its free resources have
// room for and no more, then goes on as they free up.
func TestWorkerClaimsByFreeResources(t *testing.T) {
	core := &startCore{}
	release := make(chan struct{})
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, j *connectorpb.ExecuteJob) {
		<-release
		sendDone(s, j)
	})}
	const total, room = 20, 6
	for i := range total {
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("job-%d", i), Tool: "t", Image: fmt.Sprintf("ghcr.io/x/t%d:1", i), Category: "vulnerabilities"})
	}
	claimed := func() int {
		core.mu.Lock()
		defer core.mu.Unlock()
		return total - len(core.queue)
	}
	startWorker(t, core, engine, func(c *config.Config) { c.MaxConcurrency = 0 })
	waitFor(t, 20*time.Second, func() bool { return claimed() >= room })
	time.Sleep(3 * pollBusyDelay) // time for a claim too many
	if n := claimed(); n != room {
		t.Fatalf("claimed %d jobs, want %d", n, room)
	}
	close(release)
	waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == total })
}

// Jobs that wait for a container of their own image leave the node free: jobs
// of other images must not stay in core because of them.
func TestWorkerClaimsPastJobsOfABusyImage(t *testing.T) {
	core := &startCore{}
	block := make(chan struct{})
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, j *connectorpb.ExecuteJob) {
		if strings.HasPrefix(j.JobId, "slow") {
			<-block
		}
		sendDone(s, j)
	})}
	add := func(id, image string) {
		core.queue = append(core.queue, &pb.Job{Id: id, Tool: "t", Image: "ghcr.io/x/" + image + ":1", Category: "vulnerabilities"})
	}
	for i := range 6 { // as many as the node has room for
		add(fmt.Sprintf("slow%d", i), "slow")
	}
	for i := range 8 {
		add(fmt.Sprintf("quick%d", i), fmt.Sprintf("q%d", i))
	}
	defer close(block)
	startWorker(t, core, engine, func(c *config.Config) { c.MaxConcurrency = 0 })
	waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == 8 })
}

// So do jobs that wait for a broken image to cool down.
func TestWorkerClaimsPastJobsOfABrokenImage(t *testing.T) {
	core := &startCore{}
	engine := &startEngine{connector: fakeConnector(func(s connectorpb.ConnectorService_ConnectClient, j *connectorpb.ExecuteJob) {
		sendDone(s, j)
	})}
	for i := range 6 { // as many as the node has room for
		core.queue = append(core.queue, &pb.Job{Id: fmt.Sprintf("broken%d", i), Tool: "t", Image: "ghcr.io/x/broken:1", Category: "vulnerabilities"})
	}
	core.queue = append(core.queue, &pb.Job{Id: "good", Tool: "t", Image: "ghcr.io/x/good:1", Category: "vulnerabilities"})
	startWorker(t, core, engine, func(c *config.Config) {
		c.MaxConcurrency = 0
		for range 6 {
			imageBackoff.RecordFailure("ghcr.io/x/broken:1", "exits at once")
		}
	})
	waitFor(t, 10*time.Second, func() bool { return len(core.getResults()) == 1 })
	if id := core.getResults()[0].jobID; id != "good" {
		t.Errorf("job %s ended, want the good one", id)
	}
}

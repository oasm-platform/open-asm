package worker

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
)

func assertGenerations(t *testing.T, jobsSrv *testJobsServer, want *int32) {
	t.Helper()
	show := func(v *int32) string {
		if v == nil {
			return "none"
		}
		return strconv.Itoa(int(*v))
	}
	results := jobsSrv.getResults()
	if len(results) == 0 {
		t.Fatal("nothing was reported")
	}
	for _, r := range results {
		if show(r.runGeneration) != show(want) {
			t.Fatalf("report of %s (error=%t raw=%q) carried run_generation %s, want %s",
				r.jobID, r.isError, r.raw, show(r.runGeneration), show(want))
		}
	}
}

// Core drops a result of an earlier run by its run_generation, so every report
// of a finished execution carries the one of its claim.
func TestEveryDrainReportCarriesTheRunGeneration(t *testing.T) {
	finding := []*connectorpb.Finding{{Name: "f", Ports: []string{"tcp/443"}, Data: `{"a":1}`}}
	outcomes := map[string]func(p *connector.Proxy, execID string){
		"clean done": func(p *connector.Proxy, execID string) {
			p.ForwardResult(execID, []byte("payload"), finding)
			p.MarkDone(execID)
		},
		"done without results": func(p *connector.Proxy, execID string) { p.MarkDone(execID) },
		"done with error": func(p *connector.Proxy, execID string) {
			p.SetError(execID, "boom")
			p.MarkDone(execID)
		},
		"disconnected": func(*connector.Proxy, string) {},
		"partial": func(p *connector.Proxy, execID string) {
			p.ForwardResult(execID, []byte("payload"), finding)
		},
	}
	categories := []string{"subdomains", "http_probe", "ports_scanner", "vulnerabilities", "screenshot", "url_discovery", "other"}
	for _, category := range categories {
		for name, outcome := range outcomes {
			t.Run(category+"/"+name, func(t *testing.T) {
				resetWorkerGlobals()
				client, jobsSrv, fakeRT := newWorkerTestSetup(t)
				mgr := execution.NewManager(fakeRT, 0)
				proxy := connector.NewProxy()
				jobsSrv.nextFn = func() (*pb.Job, error) {
					return &pb.Job{Id: "job-gen", Tool: "nuclei", Image: "ghcr.io/open-asm/gen:1.0", Category: category, RunGeneration: proto.Int32(3)}, nil
				}
				released := make(chan struct{})
				processJob(context.Background(), pullJob(t, client), client, make(chan TuiEvent, 256), mgr, proxy, func() { close(released) })
				execID, ok := findExecutionByJob("job-gen")
				if !ok {
					t.Fatal("no execution")
				}

				outcome(proxy, execID)
				proxy.OnConnectorDown(execID)
				select {
				case <-released:
				case <-time.After(5 * time.Second):
					t.Fatal("drain did not finish")
				}

				// A clean done of a per-chunk category without results
				// reports nothing else than what it streamed.
				assertGenerations(t, jobsSrv, proto.Int32(3))
			})
		}
	}
}

// Jobs refused before a container runs report their generation too.
func TestEveryRefusalCarriesTheRunGeneration(t *testing.T) {
	const image = "ghcr.io/open-asm/gen:1.0"
	cases := map[string]struct {
		job     *pb.Job
		noMgr   bool
		createE error
		cancel  bool
	}{
		"no image":       {job: &pb.Job{Tool: "nuclei"}},
		"no engine":      {job: &pb.Job{Tool: "nuclei", Image: image}, noMgr: true},
		"upstream":       {job: &pb.Job{Tool: "nuclei", Image: image, UpstreamRequired: true}},
		"submit failure": {job: &pb.Job{Tool: "nuclei", Image: image}, createE: errors.New("no such image")},
		"cancelled":      {job: &pb.Job{Tool: "nuclei", Image: image}, cancel: true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			resetWorkerGlobals()
			client, jobsSrv, fakeRT := newWorkerTestSetup(t)
			fakeRT.CreateErr = tc.createE
			mgr := execution.NewManager(fakeRT, 0)
			if tc.noMgr {
				mgr = nil
			}
			tc.job.Id, tc.job.Category, tc.job.RunGeneration = "job-gen", "ports_scanner", proto.Int32(0)
			jobsSrv.nextFn = func() (*pb.Job, error) { return tc.job, nil }
			job := pullJob(t, client)
			if tc.cancel {
				trackClaimedJobs([]*pb.Job{job}, time.Now())
				cancelJob(job.Id, "cancelled by user", gen(0), time.Now())
			}

			processJob(context.Background(), job, client, make(chan TuiEvent, 256), mgr, connector.NewProxy(), func() {})

			assertGenerations(t, jobsSrv, proto.Int32(0))
		})
	}
}

// A re-claim of the same job id while the earlier run is still draining must
// not lend that run its generation.
func TestReclaimDoesNotChangeTheGenerationOfTheRunningClaim(t *testing.T) {
	for name, first := range map[string]*int32{"generation": proto.Int32(1), "older core": nil} {
		t.Run(name, func(t *testing.T) {
			resetWorkerGlobals()
			client, jobsSrv, fakeRT := newWorkerTestSetup(t)
			mgr := execution.NewManager(fakeRT, 0)
			proxy := connector.NewProxy()
			jobsSrv.nextFn = func() (*pb.Job, error) {
				return &pb.Job{Id: "job-gen", Tool: "nuclei", Image: "ghcr.io/open-asm/gen:1.0", Category: "ports_scanner", RunGeneration: first}, nil
			}
			released := make(chan struct{})
			processJob(context.Background(), pullJob(t, client), client, make(chan TuiEvent, 256), mgr, proxy, func() { close(released) })
			execID, ok := findExecutionByJob("job-gen")
			if !ok {
				t.Fatal("no execution")
			}

			trackClaimedJobs([]*pb.Job{{Id: "job-gen", RunGeneration: proto.Int32(2)}}, time.Now())
			proxy.MarkDone(execID)
			proxy.OnConnectorDown(execID)
			select {
			case <-released:
			case <-time.After(5 * time.Second):
				t.Fatal("drain did not finish")
			}

			assertGenerations(t, jobsSrv, first)
		})
	}
}

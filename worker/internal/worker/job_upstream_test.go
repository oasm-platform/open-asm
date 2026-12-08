package worker

import (
	"context"
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/grpcclient"
	"oasm-worker/internal/runtime"
)

const upstreamProxyJSON = `{"id":"p1","name":"one","protocol":"socks5","host":"198.51.100.7","port":1080,"username":"proxy-user","password":"proxy-pass-1"}`

// An HTTP proxy whose CONNECT carries a workspace header.
const upstreamHeaderProxyJSON = `{"id":"p2","name":"two","protocol":"http","host":"198.51.100.8","port":3128,"headers":[{"name":"X-Session","value":"hdr-secret-1"}]}`

// sealForWorker seals a bundle to the test worker's key, as core-api does.
func sealForWorker(t *testing.T, client *grpcclient.Client, jobID, plaintext string) *pb.SealedSecrets {
	t.Helper()
	pub, err := hpke.DHKEM(ecdh.P256()).NewPublicKey(client.EncryptionPublicKey())
	if err != nil {
		t.Fatalf("worker public key: %v", err)
	}
	enc, sender, err := hpke.NewSender(pub, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte("oasm job secrets v1"))
	if err != nil {
		t.Fatal(err)
	}
	ct, err := sender.Seal([]byte(jobID+"|test-worker"), []byte(plaintext))
	if err != nil {
		t.Fatal(err)
	}
	return &pb.SealedSecrets{Enc: enc, Ciphertext: ct}
}

func setUpstreamCapable(t *testing.T, v bool) {
	t.Helper()
	prev := canRouteUpstream
	canRouteUpstream = v
	t.Cleanup(func() { canRouteUpstream = prev })
}

// runRefusedConnectorJob runs job and asserts it failed with want before any
// container was created. The image is backing off with a tiny wait budget, so
// a refusal that came after the backoff wait reports the backoff instead.
func runRefusedConnectorJob(t *testing.T, job func(*grpcclient.Client) *pb.Job, want string) {
	t.Helper()
	resetWorkerGlobals()
	backoff := execution.NewImageBackoff()
	backoff.RecordFailure("img:upstream", "earlier failure")
	old := swapImageBackoff(backoff)
	prevBudget := imageBackoffWaitBudget
	imageBackoffWaitBudget = 10 * time.Millisecond
	t.Cleanup(func() { swapImageBackoff(old); imageBackoffWaitBudget = prevBudget })

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	j := job(client)
	jobsSrv.nextFn = func() (*pb.Job, error) { return j, nil }

	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, nil, "", make(chan TuiEvent, 64),
		execution.NewManager(fakeRT, 0), connector.NewProxy(), func() { t.Error("semaphore released by an async drain") })

	if !hadJob || usedAsync {
		t.Fatalf("expected (true, false), got (%v, %v)", hadJob, usedAsync)
	}
	if n := fakeRT.CreateCallCount(); n != 0 {
		t.Fatalf("refused job started %d containers", n)
	}
	results := jobsSrv.getResults()
	if len(results) != 1 || !results[0].isError || results[0].raw != want {
		t.Fatalf("results = %+v, want one error %q", results, want)
	}
}

func upstreamJob(t *testing.T, client *grpcclient.Client, id, plaintext string, mutate func(*pb.Job)) *pb.Job {
	j := &pb.Job{Id: id, Tool: "nuclei", Image: "img:upstream", Category: "vulnerabilities"}
	if plaintext != "" {
		j.Sealed = sealForWorker(t, client, id, plaintext)
	}
	if mutate != nil {
		mutate(j)
	}
	return j
}

func TestProcessConnectorJobUpstreamMissingFails(t *testing.T) {
	setUpstreamCapable(t, true)
	const want = "upstream proxies required but not delivered"
	required := func(j *pb.Job) { j.UpstreamRequired = true }

	t.Run("sealed without upstream", func(t *testing.T) {
		runRefusedConnectorJob(t, func(c *grpcclient.Client) *pb.Job {
			return upstreamJob(t, c, "job-up-miss", `{"config":{},"inputs":{}}`, required)
		}, want)
	})
	t.Run("empty proxy list", func(t *testing.T) {
		runRefusedConnectorJob(t, func(c *grpcclient.Client) *pb.Job {
			return upstreamJob(t, c, "job-up-empty", `{"config":{},"inputs":{},"upstream":{"proxies":[]}}`, required)
		}, want)
	})
	t.Run("not sealed at all", func(t *testing.T) {
		runRefusedConnectorJob(t, func(c *grpcclient.Client) *pb.Job {
			return upstreamJob(t, c, "job-up-nosealed", "", required)
		}, want)
	})
}

func TestProcessConnectorJobDirectEgressUpstreamFails(t *testing.T) {
	setUpstreamCapable(t, true)
	plain := `{"config":{},"inputs":{},"upstream":{"proxies":[` + upstreamProxyJSON + `]}}`
	runRefusedConnectorJob(t, func(c *grpcclient.Client) *pb.Job {
		return upstreamJob(t, c, "job-up-direct", plain, func(j *pb.Job) { j.Tool = "nmap"; j.DirectEgress = true })
	}, "nmap cannot run through upstream proxies")
}

// Delivered proxies make the job require a route even if the flag is unset.
func TestProcessConnectorJobUpstreamOnIncapableWorkerFails(t *testing.T) {
	setUpstreamCapable(t, false)
	plain := `{"config":{},"inputs":{},"upstream":{"proxies":[` + upstreamProxyJSON + `]}}`
	runRefusedConnectorJob(t, func(c *grpcclient.Client) *pb.Job {
		return upstreamJob(t, c, "job-up-incap", plain, nil)
	}, "this worker cannot route upstream proxies")
}

// Egress keys a route by workspace and denies one without it: the container
// would start and see every connection refused, so a scanner could report
// nothing found. The job is refused before any container instead.
func TestProcessConnectorJobUpstreamWithoutWorkspaceFails(t *testing.T) {
	setUpstreamCapable(t, true)
	plain := `{"config":{},"inputs":{},"upstream":{"proxies":[` + upstreamProxyJSON + `]}}`
	runRefusedConnectorJob(t, func(c *grpcclient.Client) *pb.Job {
		return upstreamJob(t, c, "job-up-nows", plain, func(j *pb.Job) { j.UpstreamRequired = true })
	}, "upstream proxies require a workspace")
}

func TestProcessConnectorJobInvalidProxyFails(t *testing.T) {
	setUpstreamCapable(t, true)
	plain := `{"config":{},"inputs":{},"upstream":{"proxies":[` + upstreamProxyJSON + `,{"id":"p2","name":"two","protocol":"http","host":"127.0.0.1","port":8080}]}}`
	resetWorkerGlobals()
	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	j := upstreamJob(t, client, "job-up-invalid", plain, func(j *pb.Job) { j.UpstreamRequired = true })
	jobsSrv.nextFn = func() (*pb.Job, error) { return j, nil }

	processJob(context.Background(), pullJob(t, client), client, nil, "", make(chan TuiEvent, 64),
		execution.NewManager(fakeRT, 0), connector.NewProxy(), nil)

	if n := fakeRT.CreateCallCount(); n != 0 {
		t.Fatalf("job with an invalid proxy started %d containers", n)
	}
	results := jobsSrv.getResults()
	if len(results) != 1 || !results[0].isError || !strings.HasPrefix(results[0].raw, "cannot open the job secrets") {
		t.Fatalf("results = %+v", results)
	}
	if strings.Contains(results[0].raw, "198.51.100.7") || strings.Contains(results[0].raw, "proxy-pass-1") {
		t.Fatalf("error leaks a proxy: %q", results[0].raw)
	}
}

// A routable job runs with its proxies in the Manager's route only: the
// runtime spec carries none, and the job's masker hides the credentials.
func TestProcessConnectorJobUpstreamRouted(t *testing.T) {
	setUpstreamCapable(t, true)
	resetWorkerGlobals()
	old := swapImageBackoff(execution.NewImageBackoff())
	t.Cleanup(func() { swapImageBackoff(old) })

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	plain := `{"config":{},"inputs":{},"upstream":{"proxies":[` + upstreamProxyJSON + `,` + upstreamHeaderProxyJSON + `]}}`
	j := upstreamJob(t, client, "job-up-ok", plain, func(j *pb.Job) { j.UpstreamRequired = true; j.WorkspaceId = "ws-1" })
	jobsSrv.nextFn = func() (*pb.Job, error) { return j, nil }

	mgr := execution.NewManager(fakeRT, 0)
	proxy := connector.NewProxy()
	released := make(chan struct{}, 1)
	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, nil, "", make(chan TuiEvent, 64),
		mgr, proxy, func() { released <- struct{}{} })
	t.Cleanup(func() {
		proxy.OnConnectorDown("exec-1")
		select {
		case <-released:
		case <-time.After(5 * time.Second):
			t.Error("drain did not finish")
		}
	})

	if !hadJob || !usedAsync || fakeRT.CreateCallCount() != 1 {
		t.Fatalf("expected the connector to start, got (%v, %v) creates=%d results=%+v", hadJob, usedAsync, fakeRT.CreateCallCount(), jobsSrv.getResults())
	}
	if up := fakeRT.CreateSpecs[0].Upstream; up != nil {
		t.Fatalf("runtime spec carries %d proxies", len(up))
	}
	route, ok := mgr.RouteFor("exec-1")
	if !ok || len(route.Upstream) != 2 || route.Upstream[0].Password != "proxy-pass-1" ||
		len(route.Upstream[1].Headers) != 1 || route.WorkspaceID != "ws-1" {
		t.Fatalf("route = %v (ok %t)", route.Upstream, ok)
	}

	bridgeMu.Lock()
	entry := bridge["exec-1"]
	bridgeMu.Unlock()
	if entry == nil {
		t.Fatal("no bridge entry")
	}
	basic := base64.StdEncoding.EncodeToString([]byte("proxy-user:proxy-pass-1"))
	got := entry.mask.Mask("u=proxy-user p=proxy-pass-1 auth=" + basic + " h=hdr-secret-1")
	if got != "u=*** p=*** auth=*** h=***" {
		t.Fatalf("mask = %q", got)
	}
}

// Built-in jobs run on the worker host, outside the egress proxy: one that
// needs an upstream route is failed before anything runs.
func TestProcessJobBuiltinUpstreamRequiredFails(t *testing.T) {
	setUpstreamCapable(t, true)
	marker := filepath.Join(t.TempDir(), "ran")
	noBrowser := func() (*rod.Browser, error) {
		t.Error("browser acquired for a refused job")
		return nil, errors.New("refused")
	}

	for name, tc := range map[string]struct {
		job  *pb.Job
		want string
	}{
		"shell":      {&pb.Job{Id: "job-up-shell", Tool: "subfinder", Category: "subdomains", Command: strPtr("touch " + marker)}, "subfinder cannot run through upstream proxies"},
		"screenshot": {&pb.Job{Id: "job-up-shot", Tool: "screenshot", Category: "screenshot", Command: strPtr("screenshot https://example.com")}, "screenshot cannot run through upstream proxies"},
	} {
		t.Run(name, func(t *testing.T) {
			client, jobsSrv, _ := newWorkerTestSetup(t)
			tc.job.UpstreamRequired = true
			jobsSrv.nextFn = func() (*pb.Job, error) { return tc.job, nil }

			hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, noBrowser, "", make(chan TuiEvent, 64), nil, nil, nil)

			if !hadJob || usedAsync {
				t.Fatalf("expected (true, false), got (%v, %v)", hadJob, usedAsync)
			}
			if _, err := os.Stat(marker); err == nil {
				t.Fatal("the command ran")
			}
			results := jobsSrv.getResults()
			if len(results) != 1 || !results[0].isError || results[0].raw != tc.want {
				t.Fatalf("results = %+v, want one error %q", results, tc.want)
			}
		})
	}
}

// The runtime refusing an unroutable container is a worker setup problem,
// not an image defect: the job fails, the image is not backed off.
func TestProcessConnectorJobUnroutableCreateDoesNotBackOffImage(t *testing.T) {
	setUpstreamCapable(t, true)
	resetWorkerGlobals()
	backoff := execution.NewImageBackoff()
	old := swapImageBackoff(backoff)
	t.Cleanup(func() { swapImageBackoff(old) })

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	fakeRT.CreateErr = runtime.ErrUpstreamUnroutable
	plain := `{"config":{},"inputs":{},"upstream":{"proxies":[` + upstreamProxyJSON + `]}}`
	j := upstreamJob(t, client, "job-up-unroutable", plain, func(j *pb.Job) { j.UpstreamRequired = true; j.WorkspaceId = "ws-1" })
	jobsSrv.nextFn = func() (*pb.Job, error) { return j, nil }

	hadJob, usedAsync := processJob(context.Background(), pullJob(t, client), client, nil, "", make(chan TuiEvent, 64),
		execution.NewManager(fakeRT, 0), connector.NewProxy(), nil)

	if !hadJob || usedAsync {
		t.Fatalf("expected (true, false), got (%v, %v)", hadJob, usedAsync)
	}
	results := jobsSrv.getResults()
	if len(results) != 1 || !results[0].isError || !strings.Contains(results[0].raw, runtime.ErrUpstreamUnroutable.Error()) {
		t.Fatalf("results = %+v", results)
	}
	if ok, _ := backoff.Allow("img:upstream"); !ok {
		t.Fatalf("image backed off for a worker routing refusal (last failure: %s)", backoff.LastFailureReason("img:upstream"))
	}
}

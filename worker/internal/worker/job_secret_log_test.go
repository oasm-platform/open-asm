package worker

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/structpb"

	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// A connector that reports a finding and then fails with the job secret in its
// error: neither the partial reason nor the worker's log may hold the secret.
func TestSecretInAConnectorErrorIsMaskedEverywhere(t *testing.T) {
	const secret = "s3cr3t-api-key-value"
	if os.Getenv("OASM_TEST_CHILD") == "" { // the log goes to the process's stderr
		cmd := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
		cmd.Env = append(os.Environ(), "OASM_TEST_CHILD=1")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		if !strings.Contains(string(out), "401 for key ***") {
			t.Errorf("the masked error is not in the log:\n%s", out)
		}
		for _, l := range strings.Split(string(out), "\n") {
			if strings.Contains(l, secret) {
				t.Errorf("secret in the log: %s", l)
			}
		}
		return
	}

	core := &startCore{}
	engine := &startEngine{connector: fakeConnector(func(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		sendFinding(stream, job)
		_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Done{
			Done: &connectorpb.Done{ExecutionId: job.ExecutionId, Error: "401 for key " + secret},
		}})
	})}
	stop := startWorker(t, core, engine, nil)
	cfg, _ := structpb.NewStruct(map[string]any{"api_key": secret})
	core.mu.Lock()
	core.queue = append(core.queue, &pb.Job{Id: "j1", Tool: "x", Image: "ghcr.io/open-asm/x:1", Category: "vulnerabilities", Config: cfg})
	core.mu.Unlock()
	waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == 1 })
	stop()
	if reason := core.getResults()[0].partialReason; reason != "401 for key ***" {
		t.Errorf("partial reason = %q", reason)
	}
}

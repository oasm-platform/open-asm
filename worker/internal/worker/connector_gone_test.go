package worker

import (
	"context"
	"fmt"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"oasm-worker/internal/config"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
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

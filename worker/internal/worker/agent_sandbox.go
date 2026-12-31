package worker

import (
	"context"
	"fmt"
	"time"

	"oasm-worker/internal/config"
	"oasm-worker/internal/grpcclient"
	"oasm-worker/internal/runtime"
)

// sandboxWanted decides whether agent commands run in the sandbox, given
// whether a container engine is there.
func sandboxWanted(mode config.AgentSandboxMode, engine bool) bool {
	switch mode {
	case config.AgentSandboxOn:
		return true
	case config.AgentSandboxOff:
		return false
	default:
		return engine
	}
}

// setupAgentSandbox decides where agent commands run. The sandbox is nil when
// it is not used or not usable; the command sandbox is nil for the host. An
// engine that is there but does not work never means the host: commands then
// fail until the operator fixes it or chooses the host.
func setupAgentSandbox(ctx context.Context, cfg *config.Config, toolPath string, grpcClient *grpcclient.Client, log *TuiLogger) (*runtime.AgentSandbox, agentCommandSandbox) {
	var engine *runtime.DockerRuntime
	err := fmt.Errorf("docker runtime unavailable (WORKER_MODE=%q)", cfg.Mode)
	present := false
	if cfg.Mode == "node" && cfg.AgentSandbox != config.AgentSandboxOff {
		engine, err = runtime.NewSandboxEngine(ctx, log)
		present = !runtime.IsEngineAbsent(err)
	}
	if !sandboxWanted(cfg.AgentSandbox, present) {
		log.Warning("agent shell commands run on this host as the worker's user and can read its files; run the worker with --mode node and Docker to sandbox them")
		return nil, nil
	}

	var sb *runtime.AgentSandbox
	if err == nil {
		sb, err = initAgentSandbox(ctx, engine, cfg, toolPath, grpcClient, log)
	}
	if err != nil {
		if cfg.AgentSandbox == config.AgentSandboxAuto {
			err = fmt.Errorf("%w (WORKER_AGENT_SANDBOX=false runs agent commands on the host instead)", err)
		}
		log.Error("agent sandbox unavailable — agent shell commands will FAIL (no host fallback): %v", err)
	} else {
		sb.PrepareImage()
	}
	return sb, selectCommandSandbox(true, sb, err)
}

// initAgentSandbox builds the agent command sandbox on the Docker runtime and
// removes sandbox containers a previous run of this worker leaked. Bounded so
// a hung engine cannot stall startup. Runs before Connect, like the connector
// orphan reconcile, so OwnerID is still the boot identity and no session of
// this process exists yet.
func initAgentSandbox(ctx context.Context, rt *runtime.DockerRuntime, cfg *config.Config, toolPath string, grpcClient *grpcclient.Client, log *TuiLogger) (*runtime.AgentSandbox, error) {
	ictx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	sb, err := runtime.NewAgentSandbox(ictx, rt, runtime.AgentSandboxOptions{
		Image:       cfg.AgentSandboxImage,
		ToolPath:    toolPath,
		ToolsSource: cfg.AgentSandboxToolsSource,
		OwnerID:     grpcClient.OwnerID,
	})
	if err != nil {
		return nil, err
	}
	sb.ReconcileOrphans(ictx, grpcClient.OwnerID())

	if m := sb.ToolsMount(); m != nil {
		log.Success("agent sandbox enabled (image %s, tools %s %s -> %s read-only)", sb.Image(), m.Type, m.Source, m.Target)
	} else {
		log.Warning("agent sandbox enabled (image %s) WITHOUT a tools mount: the worker's tool path is not a volume or bind; set WORKER_AGENT_SANDBOX_TOOLS_SOURCE", sb.Image())
	}
	return sb, nil
}

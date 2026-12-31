// Package cli
package cli

import (
	"context"
	"fmt"
	"io"
	"oasm-worker/internal/buildinfo"
	"oasm-worker/internal/config"
	"oasm-worker/internal/tui"
	"oasm-worker/internal/worker"
	"os"
	"os/signal"
	"syscall"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/spf13/cobra"
	"github.com/spf13/viper"
)

// resolveMode returns the mode explicitly supplied via the environment
// (WORKER_MODE), falling back to the entrypoint's default. The Docker image
// runs the headless entrypoint and sets WORKER_MODE=node, so the reported mode
// and the connector machinery stay node without a --mode CLI flag.
func resolveMode(cfg *config.Config, defaultMode string) string {
	if cfg.Mode != "" {
		return cfg.Mode
	}
	return defaultMode
}

func App() error {
	protectProcess()
	cfg, err := config.LoadConfig()
	if err != nil {
		return fmt.Errorf("fail to load config: %v", err)
	}
	cfg.Mode = resolveMode(cfg, "cli")

	if cfg.ApiKey == "" {
		return fmt.Errorf("missing required parameter --api-key (or env WORKER_API_KEY)")
	}

	// Every signal that ends the process by default has to go through the TUI,
	// or the terminal is left in raw mode.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	defer stop()

	// Save real stdout/stderr for Bubbletea, redirect to /dev/null
	// so library stderr output doesn't interfere with TUI rendering
	realStdout := os.Stdout
	realStderr := os.Stderr
	if devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0); err == nil {
		os.Stdout = devNull
		os.Stderr = devNull
	}
	defer func() {
		os.Stdout = realStdout
		os.Stderr = realStderr
	}()

	start := func(ctx context.Context, events chan<- worker.TuiEvent) { worker.Start(ctx, cfg, events) }
	return runTUI(ctx, stop, start, realStderr, func(events <-chan worker.TuiEvent) *tea.Program {
		// The TUI's own handler would exit without stopping the worker.
		return tea.NewProgram(tui.NewModel(cfg, events), tea.WithOutput(realStdout), tea.WithoutSignalHandler())
	})
}

// workerStopLimit bounds the wait for a worker that is stopping, which bounds
// itself to less (see worker.Start).
const workerStopLimit = 15 * time.Second

// runTUI runs the worker under a TUI. Whichever ends first, the user leaving
// the TUI, a signal (ctx) or the worker, ends the other one too: the process
// must not exit before the worker has stopped its jobs and containers. stop
// cancels ctx and gives signals their default back, so that a second one kills.
func runTUI(ctx context.Context, stop func(), start func(context.Context, chan<- worker.TuiEvent), out io.Writer, newProgram func(<-chan worker.TuiEvent) *tea.Program) error {
	events := make(chan worker.TuiEvent, 100)
	stopped := make(chan struct{})
	go func() {
		// events stays open: goroutines of the worker may still log.
		defer close(stopped)
		start(ctx, events)
	}()

	p := newProgram(events)
	go func() {
		select {
		case <-ctx.Done():
			p.Quit()
		case <-stopped:
			// Queued behind the last log lines, which say why it stopped.
			events <- worker.TuiEvent{Type: worker.EventStopped}
		}
	}()
	_, err := p.Run()

	stop()
	fmt.Fprintln(out, "Stopping the worker and its containers...")
	limit := time.After(workerStopLimit)
	for {
		select {
		case <-events: // nobody shows them any more, but a full channel blocks the worker
			continue
		case <-stopped:
		case <-limit:
			fmt.Fprintln(out, "The worker did not stop in time; containers may be left running.")
		}
		break
	}
	if err != nil {
		return fmt.Errorf("TUI error: %v", err)
	}
	return nil
}

// AppHeadless runs the worker without a TUI (headless mode).
// Intended for Docker / production deployments where no TTY is available.
// Log output goes to stderr via TuiLogger's headless fallback.
func AppHeadless() error {
	protectProcess()
	cfg, err := config.LoadConfig()
	if err != nil {
		return fmt.Errorf("fail to load config: %v", err)
	}
	cfg.Mode = resolveMode(cfg, "node")

	if cfg.ApiKey == "" {
		return fmt.Errorf("missing required parameter --api-key (or env WORKER_API_KEY)")
	}

	signals := []os.Signal{os.Interrupt, syscall.SIGTERM}
	if !signal.Ignored(syscall.SIGHUP) { // started with nohup
		signals = append(signals, syscall.SIGHUP)
	}
	ctx, stop := signal.NotifyContext(context.Background(), signals...)
	defer stop()
	// The first signal stops the worker, a second one kills it.
	context.AfterFunc(ctx, stop)

	// Headless mode: no TUI. Pass nil events channel.
	// TuiLogger falls back to writing formatted logs to stderr.
	// Library stderr output also goes to stderr — fine for Docker.
	worker.Start(ctx, cfg, nil)
	return nil
}

func Execute() {
	if err := rootCommand("cli").Execute(); err != nil {
		os.Exit(1)
	}
}

// rootCommand builds the worker CLI command. The default mode ("cli" or
// "node") selects between the interactive TUI and the headless worker node
// when no --mode flag is given.
func rootCommand(defaultMode string) *cobra.Command {
	rootCmd := &cobra.Command{
		Use:     "oasm-worker",
		Version: buildinfo.Current(),
		Short:   "OASM Worker is an attack surface management agent",
		Long: `OASM Worker is a high-performance agent used for attack surface management tasks.

The worker runs in one of two modes, reported to core-api when it joins:

  cli   (default) Interactive TUI worker. Launch with '--mode cli' (or simply
        without a --mode flag) and configure via the flags below or their
        WORKER_* environment variable equivalents.

  node  Headless worker node for Docker / production deployments. Launch with
        '--mode node' and configure via the flags below or WORKER_* environment
        variables (WORKER_API_KEY, WORKER_MAX_CONCURRENCY, WORKER_GRPC_HOST,
        WORKER_GRPC_PORT, WORKER_TLS_ENABLED, WORKER_TOOL_PATH, WORKER_NETWORK,
        WORKER_NAME, WORKER_CONNECTOR_ADDR). WORKER_NAME sets the name shown
        in the console; when unset the OS hostname is used. WORKER_CONNECTOR_ADDR overrides the address
        connector containers dial back on (default port 26276); when unset the
        worker auto-derives host.docker.internal and adds a host-gateway
        mapping to each container. To run several workers on one host, set
        WORKER_CONNECTOR_PORT=0 (the OS picks a free port) and give
        WORKER_CONNECTOR_ADDR without a port — the worker appends the port it
        listens on. Note: the connector gRPC port (26276) must
        be open to Docker containers in the host firewall (linux: allow from
        the docker bridge; Windows/macOS: allow the Docker Desktop VM).`,
		RunE: func(cmd *cobra.Command, args []string) error {
			mode, err := cmd.Flags().GetString("mode")
			if err != nil {
				return err
			}
			switch mode {
			case "cli":
				return App()
			case "node":
				return AppHeadless()
			default:
				return fmt.Errorf("invalid --mode %q: must be %q or %q", mode, "cli", "node")
			}
		},
	}

	rootCmd.Flags().String("mode", defaultMode, "Worker run mode: \"cli\" (interactive TUI) or \"node\" (headless worker node); overridable with WORKER_MODE")

	rootCmd.Flags().String("api-key", "", "API key for authentication")
	viper.BindPFlag("api_key", rootCmd.Flags().Lookup("api-key"))

	rootCmd.Flags().Int("max-concurrency", 0, "Ceiling on concurrent jobs; 0 (default) = none, the worker follows its free CPU/RAM")
	viper.BindPFlag("max_concurrency", rootCmd.Flags().Lookup("max-concurrency"))

	rootCmd.Flags().String("grpc-host", "localhost", "gRPC server host")
	viper.BindPFlag("grpc_host", rootCmd.Flags().Lookup("grpc-host"))

	rootCmd.Flags().Int("grpc-port", 16276, "gRPC server port")
	viper.BindPFlag("grpc_port", rootCmd.Flags().Lookup("grpc-port"))

	rootCmd.Flags().Bool("grpc-tls", false, "Connect to the gRPC server over TLS (e.g. cloud.oasm.io:443 behind Cloudflare); overridable with WORKER_TLS_ENABLED")
	viper.BindPFlag("tls_enabled", rootCmd.Flags().Lookup("grpc-tls"))

	rootCmd.Flags().String("tool-path", config.DataPath("oasm-tools"), "Tool path")
	viper.BindPFlag("tool_path", rootCmd.Flags().Lookup("tool-path"))

	rootCmd.Flags().String("network", "", "Network ID for internal network connection")
	viper.BindPFlag("network", rootCmd.Flags().Lookup("network"))

	return rootCmd
}

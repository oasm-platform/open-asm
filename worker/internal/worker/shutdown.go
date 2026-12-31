package worker

import (
	"context"
	"maps"
	"slices"
	"sync"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
)

// Shutdown timing; variables so tests can shorten them. Docker kills a stopped
// worker 10 seconds after SIGTERM, and containers left then are up forever.
var (
	// shutdownWorkGrace is how long running work may still finish by itself.
	shutdownWorkGrace = 3 * time.Second
	// shutdownLimit bounds the whole stop, short of the final telemetry report.
	shutdownLimit = 8 * time.Second
)

// stopWork waits for the running work to end, each work func returning when its
// kind has. Whatever is left after shutdownWorkGrace loses its container. ctx
// bounds it all.
func stopWork(ctx context.Context, log *TuiLogger, mgr *execution.Manager, proxy *connector.Proxy, work ...func()) {
	var wg sync.WaitGroup
	for _, wait := range work {
		wg.Go(wait)
	}
	ended := make(chan struct{})
	go func() {
		wg.Wait()
		close(ended)
	}()
	select {
	case <-ended:
	case <-time.After(shutdownWorkGrace):
		log.Warning("Work still running after %s: removing its containers", shutdownWorkGrace)
	}
	if mgr != nil {
		mgr.Shutdown(ctx)
	}
	bridgeMu.Lock()
	execs := slices.Collect(maps.Keys(bridge))
	bridgeMu.Unlock()
	for _, execID := range execs {
		proxy.OnConnectorDown(execID) // ends the drain, also of a connector that never came up
	}
	select {
	case <-ended:
		log.Info("All jobs finished")
	case <-ctx.Done():
		log.Warning("Stopping with work still running")
	}
}

//go:build unix

package worker

import (
	"context"
	"syscall"
	"testing"
	"time"

	"oasm-worker/internal/connector"
)

func processCPU(t *testing.T) time.Duration {
	t.Helper()
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		t.Fatalf("getrusage: %v", err)
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// The registration signal is a closed channel, always ready to receive: the
// drain must stop selecting on it, or it spins for the whole job.
func TestHandleConnectorResultIdlesAfterRegistration(t *testing.T) {
	resetWorkerGlobals()
	client, _, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()

	execID := "exec-idle"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-idle", category: "vulnerabilities", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 1)
	proxy.Register(execID, resultCh)
	if err := proxy.RegisterConnector(execID, &captureStream{}); err != nil {
		t.Fatal(err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		handleConnectorResult(context.Background(), execID, client, make(chan TuiEvent, 64), proxy, resultCh, time.Now(), time.Minute, nil, nil)
	}()

	time.Sleep(50 * time.Millisecond)
	before := processCPU(t)
	time.Sleep(400 * time.Millisecond)
	used := processCPU(t) - before

	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)
	<-done
	if used > 150*time.Millisecond {
		t.Fatalf("the drain used %s of CPU in 400ms while waiting for results", used)
	}
}

package worker

import (
	"context"
	"testing"
	"time"

	"oasm-worker/internal/runtime"
)

// stubOrphanReconciler records how the startup wiring called the runtime.
type stubOrphanReconciler struct {
	called      bool
	ownerID     string
	hasDeadline bool
	report      runtime.ReconcileReport
}

func (s *stubOrphanReconciler) ReconcileOrphans(ctx context.Context, ownerID string) runtime.ReconcileReport {
	s.called = true
	s.ownerID = ownerID
	_, s.hasDeadline = ctx.Deadline()
	return s.report
}

func TestReconcileStartupOrphansDelegatesWithTimeout(t *testing.T) {
	stub := &stubOrphanReconciler{report: runtime.ReconcileReport{StoppedRemoved: 2}}

	rep := reconcileStartupOrphans(context.Background(), stub, "owner-xyz", 30*time.Second)

	if !stub.called {
		t.Fatal("expected ReconcileOrphans to be invoked")
	}
	if stub.ownerID != "owner-xyz" {
		t.Fatalf("ownerID passed = %q, want %q", stub.ownerID, "owner-xyz")
	}
	if !stub.hasDeadline {
		t.Fatal("reconcile context must carry a deadline so a hung engine cannot stall startup")
	}
	if rep != stub.report {
		t.Fatalf("report = %+v, want passthrough %+v", rep, stub.report)
	}
}

package connector

import "testing"

// DockerRuntime.Create starts the container, so its connector can register
// before the Manager binds the execution to the container ID. The stream must
// still end up under that ID, or warm-pool reuse can never adopt it.
func TestBindExecAfterRegisterKeysTheStreamByContainer(t *testing.T) {
	p := NewProxy()
	stream := &fakeConnectStream{}
	if err := p.RegisterConnector("exec-1", stream); err != nil {
		t.Fatalf("RegisterConnector: %v", err)
	}

	p.BindExec("exec-1", "c1")

	select {
	case <-p.WaitRegistered("exec-1"):
	default:
		t.Fatal("registration signal lost by the late bind")
	}
	if !p.HasStream("exec-1") || !p.HasContainerStream("c1") {
		t.Fatal("stream not routed under the container after the late bind")
	}
	if n := len(p.containers); n != 1 {
		t.Fatalf("containers = %d, want the adhoc entry moved, not copied", n)
	}

	p.ReleaseExec("exec-1")
	if err := p.AdoptStream("c1", "exec-2"); err != nil {
		t.Fatalf("AdoptStream: %v", err)
	}
	job := sampleExecuteJob()
	job.ExecutionId = "exec-2"
	if err := p.SendExecute("exec-2", job); err != nil {
		t.Fatalf("SendExecute: %v", err)
	}
	if jobs := stream.sentExecutes(); len(jobs) != 1 || jobs[0].GetExecutionId() != "exec-2" {
		t.Fatalf("sent = %v, want the exec-2 job on the adopted stream", jobs)
	}
	if owner := p.StreamOwner(stream); owner != "exec-2" {
		t.Fatalf("StreamOwner = %q, want exec-2", owner)
	}

	// Teardown by container ID drops the stream and every mapping.
	p.RemoveContainer("c1")
	if len(p.containers) != 0 || len(p.execIndex) != 0 || len(p.regChans) != 0 {
		t.Fatalf("left after RemoveContainer: containers=%d execIndex=%d regChans=%d",
			len(p.containers), len(p.execIndex), len(p.regChans))
	}
}

// A dead stream is still detached after its entry moved to the container ID.
func TestUnregisterConnectorAfterLateBind(t *testing.T) {
	p := NewProxy()
	stream := &fakeConnectStream{}
	if err := p.RegisterConnector("exec-1", stream); err != nil {
		t.Fatalf("RegisterConnector: %v", err)
	}
	p.BindExec("exec-1", "c1")

	if owner := p.UnregisterConnector(stream); owner != "exec-1" {
		t.Fatalf("UnregisterConnector = %q, want exec-1", owner)
	}
	if p.HasContainerStream("c1") {
		t.Fatal("dead stream still attached")
	}
}

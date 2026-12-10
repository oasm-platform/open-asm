package connector

import (
	"testing"
	"time"

	pb "oasm-worker/internal/gen/connector"
)

func sendResult(t *testing.T, stream interface {
	Send(*pb.ConnectorMessage) error
}, execID, data string) {
	t.Helper()
	if err := stream.Send(&pb.ConnectorMessage{Message: &pb.ConnectorMessage_Result{
		Result: &pb.Result{ExecutionId: execID, Data: []byte(data), Findings: []*pb.Finding{{Name: data}}},
	}}); err != nil {
		t.Fatalf("Send Result(%s): %v", execID, err)
	}
}

func sendDone(t *testing.T, stream interface {
	Send(*pb.ConnectorMessage) error
}, execID, errMsg string) {
	t.Helper()
	if err := stream.Send(&pb.ConnectorMessage{Message: &pb.ConnectorMessage_Done{
		Done: &pb.Done{ExecutionId: execID, Error: errMsg},
	}}); err != nil {
		t.Fatalf("Send Done(%s): %v", execID, err)
	}
}

func recvResult(t *testing.T, ch chan ResultMsg, want string) {
	t.Helper()
	select {
	case got, ok := <-ch:
		if !ok || string(got.Data) != want {
			t.Fatalf("expected result %q, got %q (open=%v)", want, got.Data, ok)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timeout waiting for result %q", want)
	}
}

// assertUntouched checks that nothing reached victim: the server handles one
// stream's messages in order, so callers first wait for a later legit message
// to land, which makes these negative checks deterministic.
func assertUntouched(t *testing.T, proxy *Proxy, notif *notifierRecorder, victim string, ch chan ResultMsg) {
	t.Helper()
	select {
	case got, ok := <-ch:
		t.Fatalf("%s affected: got %q (channel open=%v)", victim, got.Data, ok)
	default:
	}
	if !proxy.Has(victim) {
		t.Fatalf("%s result channel was unregistered", victim)
	}
	if proxy.HasDone(victim) {
		t.Fatalf("%s marked done by a foreign stream", victim)
	}
	if msg, ok := proxy.PopError(victim); ok {
		t.Fatalf("%s got a foreign error %q", victim, msg)
	}
	if notif.released(victim) {
		t.Fatalf("%s released to idle by a foreign stream", victim)
	}
}

// A connector holds only its own execution's token, and execution IDs are
// sequential, so Result/Done naming another execution must never reach it:
// on a shared worker that execution may belong to another tenant.
func TestServerRejectsResultAndDoneForForeignExecution(t *testing.T) {
	srv, proxy := startTestServerWithLookup(t, "", &fakeTokenLookup{
		tokens: map[string]string{"exec-1": "tok-1", "exec-2": "tok-2"},
	})
	notif := &notifierRecorder{}
	srv.SetPoolNotifier(notif)
	conn := dialTestServer(t, srv)

	own := make(chan ResultMsg, 4)
	victim := make(chan ResultMsg, 4)
	proxy.Register("exec-1", own)
	proxy.Register("exec-2", victim)

	stream, ack := connectAndRegisterWithExecID(t, conn, "tok-1", "exec-1")
	if !ack.GetAccepted() {
		t.Fatalf("register rejected: %q", ack.GetReason())
	}

	sendResult(t, stream, "exec-2", "forged")
	sendDone(t, stream, "exec-2", "forged error")
	sendResult(t, stream, "exec-1", "legit")
	recvResult(t, own, "legit")

	assertUntouched(t, proxy, notif, "exec-2", victim)
}

// After warm-pool reuse the stream belongs to the adopting execution: its
// results flow, and the previous owner's ID no longer speaks for the stream.
func TestServerStreamOwnerFollowsAdopt(t *testing.T) {
	srv, proxy := startTestServer(t, "secret")
	notif := &notifierRecorder{}
	srv.SetPoolNotifier(notif)
	conn := dialTestServer(t, srv)

	proxy.BindExec("exec-a", "c1")
	stream, ack := connectAndRegisterWithExecID(t, conn, "secret", "exec-a")
	if !ack.GetAccepted() {
		t.Fatalf("register rejected: %q", ack.GetReason())
	}
	sendDone(t, stream, "exec-a", "")
	waitForNotifier(t, func() bool { return notif.released("exec-a") }, "ReleaseToIdle(exec-a)")
	proxy.ReleaseExec("exec-a")

	if err := proxy.AdoptStream("c1", "exec-b"); err != nil {
		t.Fatalf("AdoptStream: %v", err)
	}
	chA := make(chan ResultMsg, 4)
	chB := make(chan ResultMsg, 4)
	proxy.Register("exec-a", chA)
	proxy.Register("exec-b", chB)

	sendResult(t, stream, "exec-a", "stale")
	sendResult(t, stream, "exec-b", "fresh")
	recvResult(t, chB, "fresh")
	select {
	case got := <-chA:
		t.Fatalf("previous owner exec-a still routed: %q", got.Data)
	default:
	}

	sendDone(t, stream, "exec-b", "")
	waitForNotifier(t, func() bool { return notif.released("exec-b") }, "ReleaseToIdle(exec-b)")
}

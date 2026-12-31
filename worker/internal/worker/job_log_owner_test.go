package worker

import (
	"encoding/binary"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/structpb"

	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
)

// Job A fails while job B of the same image waits for its container: B's log
// must not become part of A's error.
func TestFailedJobReportsOnlyItsOwnLog(t *testing.T) {
	var mu sync.Mutex
	var subs []chan string
	logln := func(s string) {
		mu.Lock()
		defer mu.Unlock()
		for _, c := range subs {
			c <- s
		}
	}
	core := &startCore{}
	started := make(chan struct{}, 4)
	fail := make(chan struct{})
	engine := &startEngine{connector: fakeConnector(func(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		logln("execution started job=" + job.JobId + " config=" + job.Config["oasm_config"])
		started <- struct{}{}
		if job.JobId == "A" {
			<-fail
			time.AfterFunc(20*time.Millisecond, func() { logln("last words of A") })
			_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Done{
				Done: &connectorpb.Done{ExecutionId: job.ExecutionId, Error: "A broke"}}})
			return
		}
		sendFinding(stream, job)
		sendDone(stream, job)
	})}
	engine.logs = func(w http.ResponseWriter, r *http.Request) {
		c := make(chan string, 64)
		mu.Lock()
		subs = append(subs, c)
		mu.Unlock()
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		for {
			select {
			case s := <-c:
				b := append([]byte{1, 0, 0, 0, 0, 0, 0, 0}, s+"\n"...)
				binary.BigEndian.PutUint32(b[4:8], uint32(len(s)+1))
				_, _ = w.Write(b)
				w.(http.Flusher).Flush()
			case <-r.Context().Done():
				return
			}
		}
	}
	push := func(j *pb.Job) {
		core.mu.Lock()
		defer core.mu.Unlock()
		core.queue = append(core.queue, j)
	}
	startWorker(t, core, engine, nil)
	mk := func(id string) *pb.Job {
		cfg, _ := structpb.NewStruct(map[string]any{"rate": "10-" + id})
		return &pb.Job{Id: id, Tool: "x", Image: "ghcr.io/open-asm/x:1", Category: "vulnerabilities", WorkspaceId: "ws1", Config: cfg}
	}
	push(mk("A"))
	<-started
	push(mk("B"))
	time.Sleep(time.Second) // B is claimed and queued on the pool
	close(fail)
	waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == 2 })
	for _, r := range core.getResults() {
		if r.jobID == "A" && (!strings.Contains(r.raw, "last words of A") || strings.Contains(r.raw, "job=B")) {
			t.Errorf("job A's failure sent to core: %q", r.raw)
		}
	}
}

// Following a container's log replays all of it unless since is set.
func TestReusedContainerShowsOnlyTheJobsOwnLog(t *testing.T) {
	var mu sync.Mutex
	type entry struct {
		at   time.Time
		text string
	}
	var hist []entry
	core := &startCore{}
	engine := &startEngine{connector: fakeConnector(func(stream connectorpb.ConnectorService_ConnectClient, job *connectorpb.ExecuteJob) {
		mu.Lock()
		hist = append(hist, entry{time.Now(), "line of " + job.JobId})
		mu.Unlock()
		time.Sleep(300 * time.Millisecond)
		if job.JobId == "B" {
			_ = stream.Send(&connectorpb.ConnectorMessage{Message: &connectorpb.ConnectorMessage_Done{
				Done: &connectorpb.Done{ExecutionId: job.ExecutionId, Error: "B broke"}}})
			return
		}
		sendFinding(stream, job)
		sendDone(stream, job)
	})}
	engine.logs = func(w http.ResponseWriter, r *http.Request) {
		since := time.Time{}
		if v := r.URL.Query().Get("since"); v != "" {
			var sec, nano int64
			if _, err := fmt.Sscanf(v, "%d.%d", &sec, &nano); err != nil {
				t.Errorf("since=%q: %v", v, err)
			}
			since = time.Unix(sec, nano)
		}
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		for i := 0; r.Context().Err() == nil; time.Sleep(5 * time.Millisecond) {
			mu.Lock()
			lines := hist[i:]
			i = len(hist)
			mu.Unlock()
			for _, e := range lines {
				if e.at.Before(since) {
					continue
				}
				s := e.text
				b := append([]byte{1, 0, 0, 0, 0, 0, 0, 0}, s+"\n"...)
				binary.BigEndian.PutUint32(b[4:8], uint32(len(s)+1))
				_, _ = w.Write(b)
				w.(http.Flusher).Flush()
			}
		}
	}
	startWorker(t, core, engine, nil)
	for i, id := range []string{"A", "B"} {
		core.mu.Lock()
		core.queue = append(core.queue, &pb.Job{Id: id, Tool: "x", Image: "ghcr.io/open-asm/x:1", Category: "vulnerabilities", WorkspaceId: "ws1"})
		core.mu.Unlock()
		waitFor(t, 20*time.Second, func() bool { return len(core.getResults()) == i+1 })
	}
	if engine.created != 1 {
		t.Fatalf("%d containers, want one that is reused", engine.created)
	}
	for _, r := range core.getResults() {
		if r.jobID == "B" && (!strings.Contains(r.raw, "line of B") || strings.Contains(r.raw, "line of A")) {
			t.Errorf("job B's error: %q", r.raw)
		}
	}
}

package worker

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// wait blocks until the pulls started so far end.
func (p *prePuller) wait() { p.wg.Wait() }

// fakeImagePuller records EnsureImage calls; block holds every call until it
// is closed (nil = return at once).
type fakeImagePuller struct {
	mu      sync.Mutex
	calls   []string
	active  int
	maxSeen int
	fail    map[string]error
	block   chan struct{}
	started chan string
}

func (f *fakeImagePuller) EnsureImage(ctx context.Context, ref string) (bool, error) {
	f.mu.Lock()
	f.calls = append(f.calls, ref)
	f.active++
	if f.active > f.maxSeen {
		f.maxSeen = f.active
	}
	err := f.fail[ref]
	block, started := f.block, f.started
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.active--
		f.mu.Unlock()
	}()
	if started != nil {
		started <- ref
	}
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}
	return err == nil, err
}

func (f *fakeImagePuller) callsOf(ref string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c == ref {
			n++
		}
	}
	return n
}

type capturePrePullLog struct {
	mu    sync.Mutex
	lines []string
}

func (l *capturePrePullLog) Info(format string, args ...any) {
	l.add("INFO " + fmt.Sprintf(format, args...))
}

func (l *capturePrePullLog) Warning(format string, args ...any) {
	l.add("WARN " + fmt.Sprintf(format, args...))
}

func (l *capturePrePullLog) add(line string) {
	l.mu.Lock()
	l.lines = append(l.lines, line)
	l.mu.Unlock()
}

func (l *capturePrePullLog) all() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.lines, "\n")
}

func TestPrePuller_PullsEachImageOnceWithTwoAtATime(t *testing.T) {
	puller := &fakeImagePuller{block: make(chan struct{}), started: make(chan string, 8)}
	p := newPrePuller(context.Background(), puller, &capturePrePullLog{})

	p.Pull([]string{"a:1", "b:1", "c:1", "a:1", ""})
	// Two start; the third waits for a free slot.
	<-puller.started
	<-puller.started
	select {
	case ref := <-puller.started:
		t.Fatalf("a third pull (%s) started while two were running", ref)
	case <-time.After(100 * time.Millisecond):
	}
	close(puller.block)
	p.wait()

	for _, ref := range []string{"a:1", "b:1", "c:1"} {
		if n := puller.callsOf(ref); n != 1 {
			t.Fatalf("%s pulled %d times, want 1", ref, n)
		}
	}
	if puller.callsOf("") != 0 {
		t.Fatal("an empty image must be skipped")
	}
	if puller.maxSeen != prePullConcurrency {
		t.Fatalf("max concurrent pulls = %d, want %d", puller.maxSeen, prePullConcurrency)
	}
}

func TestPrePuller_DoesNotBlockTheCaller(t *testing.T) {
	puller := &fakeImagePuller{block: make(chan struct{})}
	defer close(puller.block)
	p := newPrePuller(context.Background(), puller, &capturePrePullLog{})

	done := make(chan struct{})
	go func() {
		p.Pull([]string{"a:1", "b:1", "c:1"})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Pull blocked on the image pulls")
	}
}

func TestPrePuller_LogsFailureAndRetriesItOnRejoin(t *testing.T) {
	puller := &fakeImagePuller{fail: map[string]error{"b:1": errors.New("manifest unknown")}}
	log := &capturePrePullLog{}
	p := newPrePuller(context.Background(), puller, log)

	p.Pull([]string{"a:1", "b:1"})
	p.wait()
	if got := log.all(); !strings.Contains(got, "WARN") || !strings.Contains(got, "b:1") || !strings.Contains(got, "manifest unknown") {
		t.Fatalf("pull failure not logged as a warning naming the image and reason:\n%s", got)
	}

	// Rejoin: the failed one is retried.
	puller.mu.Lock()
	puller.fail = nil
	puller.mu.Unlock()
	p.Pull([]string{"a:1", "b:1"})
	p.wait()
	if n := puller.callsOf("b:1"); n != 2 {
		t.Fatalf("b:1 pulled %d times, want 2 (retried after its failure)", n)
	}
}

// An image pulled on one join can be pruned before the next (docker image
// prune, disk pressure): every join asks EnsureImage again, whose inspect
// decides, so the image is pulled back instead of being taken as present for
// the worker's lifetime.
func TestPrePuller_PrunedImagePulledAgainOnRejoin(t *testing.T) {
	puller := &presenceImagePuller{present: map[string]bool{}}
	log := &capturePrePullLog{}
	p := newPrePuller(context.Background(), puller, log)

	p.Pull([]string{"a:1"})
	p.wait()
	puller.prune("a:1")
	p.Pull([]string{"a:1"})
	p.wait()
	if n := strings.Count(log.all(), "pre-pulled connector image a:1"); n != 2 {
		t.Fatalf("a:1 pulled %d times, want 2 (pulled back after the prune):\n%s", n, log.all())
	}
}

// presenceImagePuller pulls an image only when it is absent, like the Docker
// runtime's EnsureImage (inspect, then pull).
type presenceImagePuller struct {
	mu      sync.Mutex
	present map[string]bool
}

func (f *presenceImagePuller) EnsureImage(_ context.Context, ref string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.present[ref] {
		return false, nil
	}
	f.present[ref] = true
	return true, nil
}

func (f *presenceImagePuller) prune(ref string) {
	f.mu.Lock()
	delete(f.present, ref)
	f.mu.Unlock()
}

func TestPrePuller_RejoinDuringAPullDoesNotStartItTwice(t *testing.T) {
	puller := &fakeImagePuller{block: make(chan struct{}), started: make(chan string, 4)}
	p := newPrePuller(context.Background(), puller, &capturePrePullLog{})

	p.Pull([]string{"a:1"})
	<-puller.started
	p.Pull([]string{"a:1"})
	close(puller.block)
	p.wait()

	if n := puller.callsOf("a:1"); n != 1 {
		t.Fatalf("a:1 pulled %d times, want 1", n)
	}
}

func TestPrePuller_StopsOnShutdown(t *testing.T) {
	puller := &fakeImagePuller{block: make(chan struct{}), started: make(chan string, 4)}
	defer close(puller.block)
	log := &capturePrePullLog{}
	ctx, cancel := context.WithCancel(context.Background())
	p := newPrePuller(ctx, puller, log)

	p.Pull([]string{"a:1", "b:1", "c:1"})
	<-puller.started
	<-puller.started
	cancel()
	p.wait()

	puller.mu.Lock()
	calls := len(puller.calls)
	puller.mu.Unlock()
	if calls != prePullConcurrency {
		t.Fatalf("%d pulls ran, want %d: the queued one must not start after shutdown", calls, prePullConcurrency)
	}
	if got := log.all(); strings.Contains(got, "WARN") {
		t.Fatalf("shutdown must not be logged as a pull failure:\n%s", got)
	}
}

package worker

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

// imageStub stands in for the engine's image store and the background puller.
type imageStub struct {
	mu      sync.Mutex
	present bool
	pulls   []string
}

func (s *imageStub) isPresent(context.Context, string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.present, nil
}

func (s *imageStub) pull(ref string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pulls = append(s.pulls, ref)
}

func sessionBackend(t *testing.T, a *agentBrowsers, out string) string {
	t.Helper()
	m := sessionLine.FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("no session id in:\n%s", out)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.sessions[m[1]]
	if s == nil {
		t.Fatalf("session %s not listed", m[1])
	}
	return s.backend
}

// A cold pull of the Obscura image does not fit the open's 30 s budget: the
// image is pulled in the background and this session runs on Chromium, with
// a note the agent can see. Once the image is there, sessions use Obscura.
func TestObscuraImageMissing_PullsInBackgroundAndRunsOnChromium(t *testing.T) {
	srv := newFakeObscuraServe(t)
	o, rt, _ := newTestObscura(t, srv)
	a := newTestBrowsers(t)
	a.obscura = o
	a.egressLease = startTestEgress(t, "127.0.0.1/32").lease
	images := &imageStub{}
	a.imagePresent, a.pullImage = images.isPresent, images.pull
	page := serveHTML(t, map[string]string{"/": `<title>Page</title>`})

	r, err := a.runWithScreenshot(context.Background(), "open "+page.URL, "obscura:1")
	if err != nil || r.failed {
		t.Fatalf("open: err=%v failed=%t\n%s", err, r.failed, r.out)
	}
	if !strings.Contains(r.out, obscuraPullingNote) {
		t.Fatalf("open output has no pulling note:\n%s", r.out)
	}
	if b := sessionBackend(t, a, r.out); b != "chromium" {
		t.Fatalf("session backend = %q, want chromium", b)
	}
	if rt.CreateCallCount() != 0 {
		t.Fatal("no Obscura container may start while its image is missing")
	}
	if !slices.Equal(images.pulls, []string{"obscura:1"}) {
		t.Fatalf("pulls = %q, want one background pull of obscura:1", images.pulls)
	}

	images.mu.Lock()
	images.present = true
	images.mu.Unlock()
	s, done, err := a.open(context.Background(), "obscura:1")
	if err != nil {
		t.Fatal(err)
	}
	done()
	if s.backend != "obscura" || s.note != "" || rt.CreateCallCount() != 1 {
		t.Fatalf("with the image present: backend=%q note=%q containers=%d", s.backend, s.note, rt.CreateCallCount())
	}
}

// WORKER_BROWSER_IMAGE (dev only) is pre-pulled with core's list.
func TestPrePullImagesAddsBrowserImage(t *testing.T) {
	if got := prePullImages([]string{"a:1", "b:1"}, ""); !slices.Equal(got, []string{"a:1", "b:1"}) {
		t.Fatalf("no override: %q", got)
	}
	if got := prePullImages([]string{"a:1"}, "local/obscura:dev"); !slices.Equal(got, []string{"a:1", "local/obscura:dev"}) {
		t.Fatalf("override: %q", got)
	}
}

// An image whose "obscura serve" contract broke (the container exits, never
// answers, or cannot be created) must not end every browser open: the session
// runs on Chromium with a note, and the worker warns once per image.
func TestObscuraFallback_FailedStartRunsOnChromium(t *testing.T) {
	for name, breakIt := range map[string]func(*runtime.FakeRuntime){
		"exits": func(rt *runtime.FakeRuntime) {
			rt.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Status: "exited", ExitCode: 2} })
		},
		"create fails": func(rt *runtime.FakeRuntime) { rt.CreateErr = errors.New("no such entrypoint") },
	} {
		t.Run(name, func(t *testing.T) {
			srv := newFakeObscuraServe(t)
			o, rt, mgr := newTestObscura(t, srv)
			breakIt(rt)
			a := newTestBrowsers(t)
			events := make(chan TuiEvent, 64)
			a.log = NewTuiLogger(events, "test")
			a.obscura = o
			a.egressLease = startTestEgress(t, "127.0.0.1/32").lease
			page := serveHTML(t, map[string]string{"/": `<title>Page</title>`})

			for i := range 2 {
				r, err := a.runWithScreenshot(context.Background(), "open "+page.URL, "obscura:broken")
				if err != nil || r.failed {
					t.Fatalf("open %d: err=%v failed=%t\n%s", i, err, r.failed, r.out)
				}
				if !strings.Contains(r.out, obscuraFailedNote) || !strings.Contains(r.out, "Page") {
					t.Fatalf("open %d output:\n%s", i, r.out)
				}
				if b := sessionBackend(t, a, r.out); b != "chromium" {
					t.Fatalf("open %d: backend = %q", i, b)
				}
			}
			if mgr.ActiveCount() != 0 {
				t.Fatal("a failed Obscura start must not leave an execution")
			}
			warned := 0
			for len(events) > 0 {
				if e := <-events; strings.Contains(e.Message, "obscura:broken") && strings.Contains(e.Message, "chromium") {
					warned++
				}
			}
			if warned != 1 {
				t.Fatalf("warned %d times about the image, want once", warned)
			}
		})
	}
}

// Refusals that are not the image's fault keep failing the open: a shared
// worker that cannot confine the container, the worker's own capacity, or
// the command running out of time.
func TestObscuraFallbackOnlyForStartFailures(t *testing.T) {
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	for _, tc := range []struct {
		name string
		ctx  context.Context
		err  error
		want bool
	}{
		{"container exited", context.Background(), fmt.Errorf("%w: obscura container exited (exit code 2)", errBrowserUnavailable), true},
		{"public-only refusal", context.Background(), fmt.Errorf("%w: start obscura: %w", errBrowserUnavailable, runtime.ErrPublicOnlyUnroutable), false},
		{"max concurrency", context.Background(), fmt.Errorf("%w: start obscura: %w", errBrowserUnavailable, execution.ErrMaxConcurrency), false},
		{"pool exhausted", context.Background(), fmt.Errorf("%w: start obscura: %w", errBrowserUnavailable, execution.ErrPoolExhausted), false},
		{"command timed out", canceled, fmt.Errorf("%w: %w", errBrowserUnavailable, context.Canceled), false},
	} {
		if got := obscuraFallbackOK(tc.ctx, tc.err); got != tc.want {
			t.Errorf("%s: fallback = %t, want %t", tc.name, got, tc.want)
		}
	}
}

// When the Chromium fallback fails too, the error keeps why Obscura did not
// start, and the fallback's egress lease is released.
func TestObscuraFallbackChromiumFailureKeepsObscuraCause(t *testing.T) {
	a := newAgentBrowsers(nil, noChromium)
	a.obscura = &recordingBackend{}
	leased, released := 0, 0
	a.egressLease = func(bool) (egressVia, func()) {
		leased++
		return egressVia{}, func() { released++ }
	}
	_, _, err := a.open(context.Background(), "img:1")
	if err == nil || !strings.Contains(err.Error(), "no chromium") || !strings.HasSuffix(err.Error(), "(obscura: recorded)") || !errors.Is(err, errBrowserUnavailable) {
		t.Fatalf("err = %v, want the chromium failure with the obscura cause", err)
	}
	if leased != 1 || released != 1 {
		t.Fatalf("leased %d released %d", leased, released)
	}
}

// A broken image is reported again after 10 minutes, not once per process:
// a fix or a regression in between must not go unseen.
func TestWarnObscuraFailedRateLimitedPerImage(t *testing.T) {
	events := make(chan TuiEvent, 16)
	a := newAgentBrowsers(NewTuiLogger(events, "test"), noChromium)
	now := time.Unix(1000, 0)
	a.now = func() time.Time { return now }
	warned := func() (n int) {
		for len(events) > 0 {
			if strings.Contains((<-events).Message, "failed to start") {
				n++
			}
		}
		return n
	}
	a.warnObscuraFailed("img:1", errors.New("boom"))
	a.warnObscuraFailed("img:1", errors.New("boom"))
	a.warnObscuraFailed("img:2", errors.New("boom"))
	if n := warned(); n != 2 {
		t.Fatalf("warned %d times, want once per image", n)
	}
	now = now.Add(9 * time.Minute)
	a.warnObscuraFailed("img:1", errors.New("boom"))
	if n := warned(); n != 0 {
		t.Fatalf("warned %d times within 10 minutes", n)
	}
	now = now.Add(time.Minute)
	a.warnObscuraFailed("img:1", errors.New("boom"))
	if n := warned(); n != 1 {
		t.Fatalf("warned %d times after 10 minutes, want 1", n)
	}
}

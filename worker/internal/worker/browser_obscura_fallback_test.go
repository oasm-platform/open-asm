package worker

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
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

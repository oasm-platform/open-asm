package worker

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/go-rod/rod"

	"oasm-worker/internal/config"
)

// recordingBackend counts opens and fails them, so a test sees which backend
// a session went to without any browser.
type recordingBackend struct{ opens []browserOpenRequest }

func (r *recordingBackend) name() string { return config.BrowserBackendObscura }

func (r *recordingBackend) open(_ context.Context, req browserOpenRequest) (*rod.Browser, func(context.Context) error, error) {
	r.opens = append(r.opens, req)
	return nil, nil, errors.New("recorded")
}

func noChromium() (*rod.Browser, func(), error) { return nil, nil, errors.New("no chromium") }

func TestBrowserBackend_DefaultChromium(t *testing.T) {
	cfg := config.Config{}
	backend, err := config.BrowserBackend(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if use, _ := obscuraUsable(backend, true, true); use {
		t.Fatal("the default backend must be chromium")
	}
	a := newAgentBrowsers(nil, noChromium)
	if b, _ := a.backendFor("ghcr.io/oasm-platform/connector-obscura:0.2.9"); b.name() != config.BrowserBackendChromium {
		t.Fatalf("backend = %s", b.name())
	}
}

func TestObscuraUsable(t *testing.T) {
	for _, tc := range []struct {
		name               string
		backend            string
		runtime, proxyOnly bool
		want               bool
		reasonHas          string
	}{
		{"chromium chosen", config.BrowserBackendChromium, true, true, false, ""},
		{"no docker", config.BrowserBackendObscura, false, true, false, "Docker"},
		{"not confined to the egress proxy", config.BrowserBackendObscura, true, false, false, "egress proxy"},
		{"usable", config.BrowserBackendObscura, true, true, true, ""},
	} {
		use, reason := obscuraUsable(tc.backend, tc.runtime, tc.proxyOnly)
		if use != tc.want || !strings.Contains(reason, tc.reasonHas) {
			t.Errorf("%s: obscuraUsable = %t, %q", tc.name, use, reason)
		}
	}
}

func TestObscuraBackend_FallsBackWithoutImage(t *testing.T) {
	rec := &recordingBackend{}
	a := newAgentBrowsers(nil, noChromium)
	a.obscura = rec

	// No image from core (an older core-api): the session runs on Chromium.
	if _, _, err := a.open(context.Background(), ""); err == nil || !strings.Contains(err.Error(), "no chromium") {
		t.Fatalf("err = %v, want the chromium launch", err)
	}
	if len(rec.opens) != 0 {
		t.Fatal("obscura must not be used without an image")
	}

	// Obscura is tried; with no egress proxy to confine a Chromium fallback,
	// its failure fails the open, retryably.
	if _, _, err := a.open(context.Background(), "img:1"); err == nil || !strings.Contains(err.Error(), "obscura is unavailable (it could not start); retry shortly") {
		t.Fatalf("err = %v, want the obscura attempt then a retryable error", err)
	}
	if len(rec.opens) != 1 || rec.opens[0].Image != "img:1" || !strings.HasPrefix(rec.opens[0].SessionID, "b-") {
		t.Fatalf("opens = %+v", rec.opens)
	}
	if a.count() != 0 {
		t.Fatal("failed opens must not leave sessions")
	}
}

func TestBrowserImageOverride(t *testing.T) {
	rec := &recordingBackend{}
	a := newAgentBrowsers(nil, noChromium)
	a.obscura = rec
	a.image = "local/obscura:dev"
	_, _, _ = a.open(context.Background(), "")
	_, _, _ = a.open(context.Background(), "from-core:1")
	if len(rec.opens) != 2 || rec.opens[0].Image != "local/obscura:dev" || rec.opens[1].Image != "local/obscura:dev" {
		t.Fatalf("opens = %+v, want WORKER_BROWSER_IMAGE every time", rec.opens)
	}
}

func TestObscuraBackend_NoImageWarnsOnce(t *testing.T) {
	events := make(chan TuiEvent, 16)
	a := newAgentBrowsers(NewTuiLogger(events, "test"), noChromium)
	a.obscura = &recordingBackend{}
	for range 3 {
		_, _, _ = a.open(context.Background(), "")
	}
	close(events)
	n := 0
	for e := range events {
		if strings.Contains(e.Message, "no browser image") {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("no-image warning logged %d times, want once", n)
	}
}

func TestBrowserCommand_ImageFromCoreReachesBackend(t *testing.T) {
	rec := &recordingBackend{}
	a := newAgentBrowsers(nil, noChromium)
	a.obscura = rec
	executeBrowserCommand(context.Background(), &recordingSender{}, "s", "open example.com", "from-core:1", a, nil)
	if len(rec.opens) != 1 || rec.opens[0].Image != "from-core:1" {
		t.Fatalf("opens = %+v, want the image core sent", rec.opens)
	}

	// WORKER_BROWSER_IMAGE, when set, wins over core's image
	rec.opens = nil
	a.image = "local/obscura:dev"
	executeBrowserCommand(context.Background(), &recordingSender{}, "s", "open example.com", "from-core:1", a, nil)
	if len(rec.opens) != 1 || rec.opens[0].Image != "local/obscura:dev" {
		t.Fatalf("opens = %+v, want WORKER_BROWSER_IMAGE", rec.opens)
	}
}

// An open that passed agentBrowsers' stopped check before shutdown must not
// launch a Chromium nobody will stop.
func TestChromiumBackend_NoLaunchAfterShutdown(t *testing.T) {
	launches := 0
	c := &chromiumBackend{launch: func() (*rod.Browser, func(), error) {
		launches++
		return nil, nil, errors.New("no chromium")
	}}
	c.shutdown()

	if err := c.ready(context.Background(), false); !errors.Is(err, errBrowserUnavailable) {
		t.Fatalf("ready after shutdown: err = %v, want errBrowserUnavailable", err)
	}
	if _, _, err := c.open(context.Background(), browserOpenRequest{}); !errors.Is(err, errBrowserUnavailable) {
		t.Fatalf("open after shutdown: err = %v, want errBrowserUnavailable", err)
	}
	if launches != 0 {
		t.Fatalf("Chromium launched %d time(s) after shutdown", launches)
	}
}

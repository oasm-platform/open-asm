package execution

import (
	"context"
	"strings"
	"testing"
	"time"

	"oasm-worker/internal/egress/upstream"
	"oasm-worker/internal/runtime"
)

// submitAndRelease runs one job to completion so its container goes idle.
func submitAndRelease(t *testing.T, mgr *Manager, spec JobSpec) {
	t.Helper()
	id, err := mgr.Submit(context.Background(), spec)
	if err != nil {
		t.Fatalf("submit %s: %v", spec.JobID, err)
	}
	if err := mgr.Release(context.Background(), id); err != nil {
		t.Fatalf("release %s: %v", spec.JobID, err)
	}
}

// A warm container keeps the env, /tmp and process state of the job it ran,
// so it is reused only for a job of the same workspace.
func TestWarmContainerIsReusedOnlyWithinItsWorkspace(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	mgr := NewManager(rt, 0)
	mgr.SetPool(NewPoolManager(time.Hour, 0, 0))
	img := "ghcr.io/oasm-platform/connector-nuclei:3"

	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "a", WorkspaceID: "ws-1"})
	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "b", WorkspaceID: "ws-2"})
	if got := len(rt.CreateSpecs); got != 2 {
		t.Fatalf("a job of another workspace must get its own container: %d created, want 2", got)
	}

	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "c", WorkspaceID: "ws-1"})
	if got := len(rt.CreateSpecs); got != 2 {
		t.Fatalf("a job of the same workspace must reuse the idle container: %d created, want 2", got)
	}
}

// Without a workspace (older core-api) a registry job carrying config never
// reuses a container: it may hold another workspace's credentials.
func TestRegistryJobWithConfigButNoWorkspaceNeverReuses(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	mgr := NewManager(rt, 0)
	mgr.SetPool(NewPoolManager(time.Hour, 0, 0))
	img := "ghcr.io/oasm-platform/connector-nuclei:3"
	config := map[string]any{"apiKey": "k"}

	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "a", Config: config})
	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "b", Config: config})

	if got := len(rt.CreateSpecs); got != 2 {
		t.Fatalf("containers created = %d, want 2 (no reuse without a workspace)", got)
	}
}

// A container created for an egress: direct job sits on the bridge network
// and goes around the egress proxy, so a routed job never reuses it.
func TestDirectContainerIsNotReusedByRoutedJob(t *testing.T) {
	rt := runtime.NewFakeRuntime()
	mgr := NewManager(rt, 0)
	mgr.SetPool(NewPoolManager(time.Hour, 0, 0))
	img := "ghcr.io/oasm-platform/connector-nuclei:3"
	routed := []upstream.Proxy{{ID: "p1", Protocol: upstream.SOCKS5, Host: "198.51.100.7", Port: 1080}}

	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "a", WorkspaceID: "ws-1", DirectEgress: true})
	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "b", WorkspaceID: "ws-1", Upstream: routed})
	if got := len(rt.CreateSpecs); got != 2 {
		t.Fatalf("a routed job reused a direct container: %d created, want 2", got)
	}

	// The proxied container it got is reusable by the next routed job.
	submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "c", WorkspaceID: "ws-1", Upstream: routed})
	if got := len(rt.CreateSpecs); got != 2 {
		t.Fatalf("a routed job must reuse a proxied container: %d created, want 2", got)
	}
}

// A warm container's connector may keep proxy tunnels open from its last
// job, so it is reused only by a job with the identical upstream route.
func TestWarmContainerIsReusedOnlyForTheSameRoute(t *testing.T) {
	img := "ghcr.io/oasm-platform/connector-nuclei:3"
	p1 := upstream.Proxy{ID: "p1", Protocol: upstream.SOCKS5, Host: "198.51.100.7", Port: 1080, Username: "u", Password: "pw"}
	p2 := upstream.Proxy{ID: "p2", Protocol: upstream.HTTP, Host: "198.51.100.8", Port: 3128}
	p1NewCreds := p1
	p1NewCreds.Password = "rotated"
	p2Session := p2
	p2Session.Headers = []upstream.Header{{Name: "X-Session", Value: "s1"}}
	p2OtherSession := p2
	p2OtherSession.Headers = []upstream.Header{{Name: "X-Session", Value: "s2"}}

	cases := []struct {
		name   string
		a, b   []upstream.Proxy
		reused bool
	}{
		{"direct then routed", nil, []upstream.Proxy{p1}, false},
		{"routed then direct", []upstream.Proxy{p1}, nil, false},
		{"different proxy", []upstream.Proxy{p1}, []upstream.Proxy{p2}, false},
		{"same proxy", []upstream.Proxy{p1}, []upstream.Proxy{p1}, true},
		{"same proxies, other order", []upstream.Proxy{p1, p2}, []upstream.Proxy{p2, p1}, true},
		{"credentials changed", []upstream.Proxy{p1}, []upstream.Proxy{p1NewCreds}, false},
		{"proxy added", []upstream.Proxy{p1}, []upstream.Proxy{p1, p2}, false},
		// Tunnels kept alive from the last job carry the old CONNECT headers.
		{"headers added", []upstream.Proxy{p2}, []upstream.Proxy{p2Session}, false},
		{"header value changed", []upstream.Proxy{p2Session}, []upstream.Proxy{p2OtherSession}, false},
		{"same headers", []upstream.Proxy{p2Session}, []upstream.Proxy{p2Session}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rt := runtime.NewFakeRuntime()
			mgr := NewManager(rt, 0)
			mgr.SetPool(NewPoolManager(time.Hour, 0, 0))
			submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "a", WorkspaceID: "ws-1", Upstream: tc.a})
			submitAndRelease(t, mgr, JobSpec{Tool: "nuclei", Image: img, JobID: "b", WorkspaceID: "ws-1", Upstream: tc.b})
			want := 2
			if tc.reused {
				want = 1
			}
			if got := len(rt.CreateSpecs); got != want {
				t.Fatalf("containers created = %d, want %d", got, want)
			}
		})
	}
}

func TestRouteFingerprintHidesCredentials(t *testing.T) {
	p := upstream.Proxy{ID: "p1", Protocol: upstream.HTTP, Host: "198.51.100.7", Port: 1080, Username: "alice", Password: "s3cret",
		Headers: []upstream.Header{{Name: "X-Key", Value: "hdr-secret"}}}
	fp := routeFingerprint([]upstream.Proxy{p})
	if fp == "" || strings.Contains(fp, "alice") || strings.Contains(fp, "s3cret") || strings.Contains(fp, "hdr-secret") {
		t.Fatalf("fingerprint %q must be a non-empty digest without credentials", fp)
	}
	if routeFingerprint(nil) != "" {
		t.Fatal("a direct route's fingerprint must be empty")
	}
}

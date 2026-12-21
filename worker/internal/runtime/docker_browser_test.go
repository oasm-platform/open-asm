package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/docker/docker/api/types/container"
)

// confinedRuntime is a fake-engine runtime whose containers can only leave
// through the egress proxy (proxy on, internal connector network).
func confinedRuntime(t *testing.T, engine *fakeDockerEngine) *DockerRuntime {
	t.Helper()
	r := newFakeDockerRuntime(t, engine, &captureLogger{})
	r.connectorNetwork, r.connectorNetworkInternal = "oasm-connectors", true
	r.ConfigureEgress("10.0.0.2:26277", "core-api", true)
	return r
}

func browserSessionSpec() JobSpec {
	return JobSpec{
		Tool: "browser", Image: "ghcr.io/oasm-platform/connector-obscura:0.2.9",
		ConnectorToken: "exec-tok", WorkerID: "owner-1", Exclusive: true,
		Env:      []string{"OASM_OBSCURA_MODE=session"},
		Labels:   map[string]string{"oasm.browser-session": "b-1", "oasm.worker": "owner-1", "oasm-managed": "false"},
		ProxyEnv: "ALL_PROXY", NoConnector: true,
	}
}

type createBody struct {
	Env        []string
	Entrypoint []string
	Cmd        []string
	Labels     map[string]string
}

func TestCreateProxyEnvIsTheOnlyProxy(t *testing.T) {
	engine := newFakeDockerEngine()
	r := confinedRuntime(t, engine)
	if _, err := r.Create(context.Background(), browserSessionSpec(), RuntimeOpts{}); err != nil {
		t.Fatal(err)
	}
	var got createBody
	if err := json.Unmarshal([]byte(engine.createBody), &got); err != nil {
		t.Fatal(err)
	}
	env := envMap(got.Env)
	if env["ALL_PROXY"] != "socks5h://oasm:exec-tok@10.0.0.2:26277" {
		t.Errorf("ALL_PROXY = %q", env["ALL_PROXY"])
	}
	// No bypass list: NO_PROXY would let a page reach the worker's own
	// ports (gRPC, egress) directly on the connector network.
	for k := range env {
		if strings.Contains(strings.ToLower(k), "proxy") && k != "ALL_PROXY" && k != "WORKER_EGRESS_PROXY" {
			t.Errorf("container env sets %s=%q", k, env[k])
		}
	}
	if env["OASM_OBSCURA_MODE"] != "session" {
		t.Errorf("extra env missing: %v", got.Env)
	}
	// The image's own entrypoint (the session adapter) runs unchanged
	if got.Entrypoint != nil || got.Cmd != nil {
		t.Errorf("entrypoint = %q cmd = %q, want the image's", got.Entrypoint, got.Cmd)
	}
	for _, arg := range append(got.Entrypoint, got.Cmd...) {
		if strings.Contains(arg, "socks5h") || strings.Contains(arg, "exec-tok") {
			t.Errorf("proxy credentials in argv: %q", arg)
		}
	}
	if got.Labels["oasm.browser-session"] != "b-1" || got.Labels["oasm.worker"] != "owner-1" ||
		got.Labels["oasm-managed"] != "true" || got.Labels["oasm.worker_id"] != "owner-1" {
		t.Errorf("labels = %v (extra labels must never replace the worker's own)", got.Labels)
	}
}

// A browser session loads arbitrary pages and never speaks the connector
// protocol: it gets nothing that reaches or authenticates on the connector
// gateway. Its token stays only in the proxy URL, the egress credential.
func TestCreateNoConnectorOmitsGatewayEnv(t *testing.T) {
	engine := newFakeDockerEngine()
	r := confinedRuntime(t, engine)
	if _, err := r.Create(context.Background(), browserSessionSpec(), RuntimeOpts{}); err != nil {
		t.Fatal(err)
	}
	var got createBody
	if err := json.Unmarshal([]byte(engine.createBody), &got); err != nil {
		t.Fatal(err)
	}
	env := envMap(got.Env)
	for _, k := range []string{"WORKER_GRPC_ADDR", "WORKER_GRPC_HOST", "WORKER_GRPC_PORT", "WORKER_TOKEN", "EXECUTION_ID"} {
		if v, ok := env[k]; ok {
			t.Errorf("session container env sets %s=%q", k, v)
		}
	}
	if env["ALL_PROXY"] != "socks5h://oasm:exec-tok@10.0.0.2:26277" {
		t.Errorf("ALL_PROXY = %q", env["ALL_PROXY"])
	}
}

func TestCreateProxyEnvRefusedWhenNotConfined(t *testing.T) {
	for name, mutate := range map[string]func(*DockerRuntime){
		"egress off":           func(d *DockerRuntime) { d.ConfigureEgress("", "", false) },
		"network not internal": func(d *DockerRuntime) { d.connectorNetworkInternal = false },
	} {
		engine := newFakeDockerEngine()
		r := confinedRuntime(t, engine)
		mutate(r)
		_, err := r.Create(context.Background(), browserSessionSpec(), RuntimeOpts{})
		if !errors.Is(err, ErrProxyOnlyUnconfined) {
			t.Errorf("%s: err = %v", name, err)
		}
		if engine.created != 0 || engine.pulled != 0 {
			t.Errorf("%s: a refused container must not touch the engine", name)
		}
	}
	engine := newFakeDockerEngine()
	r := confinedRuntime(t, engine)
	spec := browserSessionSpec()
	spec.DirectEgress = true
	if _, err := r.Create(context.Background(), spec, RuntimeOpts{}); !errors.Is(err, ErrProxyOnlyUnconfined) {
		t.Errorf("direct egress: err = %v", err)
	}
}

func TestInspectReportsConnectorNetworkAddr(t *testing.T) {
	engine := newFakeDockerEngine()
	engine.exists = true
	engine.networks = map[string]string{"bridge": "172.17.0.5", "oasm-connectors": "172.28.0.7"}
	r := confinedRuntime(t, engine)
	res, err := r.Inspect(context.Background(), Handle{ID: engine.containerID})
	if err != nil {
		t.Fatal(err)
	}
	if res.Addr != "172.28.0.7" {
		t.Fatalf("Addr = %q, want the connector network's", res.Addr)
	}
	engine.networks = map[string]string{"bridge": "172.17.0.5"}
	r.connectorNetwork = ""
	if res, _ := r.Inspect(context.Background(), Handle{ID: engine.containerID}); res.Addr != "172.17.0.5" {
		t.Fatalf("Addr = %q, want the only network's", res.Addr)
	}
}

// Worker killed with live session containers: the next start's orphan
// reconcile removes this worker's, and keeps another worker's.
func TestObscuraSessions_StartupSweepRemovesLabelled(t *testing.T) {
	engine := newFakeDockerEngine()
	r := confinedRuntime(t, engine)
	if _, err := r.Create(context.Background(), browserSessionSpec(), RuntimeOpts{}); err != nil {
		t.Fatal(err)
	}
	ours := container.Summary{ID: "session-ours", State: "running", Labels: engine.labels}
	theirs := container.Summary{ID: "session-theirs", State: "running", Labels: map[string]string{}}
	for k, v := range engine.labels {
		theirs.Labels[k] = v
	}
	theirs.Labels["oasm.worker_id"], theirs.Labels["oasm.worker"] = "owner-2", "owner-2"
	engine.list = []container.Summary{ours, theirs}

	rep := r.ReconcileOrphans(context.Background(), "owner-1")
	if rep.OwnRunningRemoved != 1 || !slices.Equal(engine.removeIDs, []string{"session-ours"}) {
		t.Fatalf("report = %+v removed = %v, want only this worker's session container", rep, engine.removeIDs)
	}
}

// Extra env must not smuggle a second proxy or a bypass list into a
// proxy-only container.
func TestCreateProxyEnvRejectsProxyKeysInEnv(t *testing.T) {
	for _, kv := range []string{"NO_PROXY=10.0.0.2", "no_proxy=*", "HTTP_PROXY=http://x", "https_proxy=http://x", "All_Proxy=socks5://x"} {
		engine := newFakeDockerEngine()
		r := confinedRuntime(t, engine)
		spec := browserSessionSpec()
		spec.Env = append(spec.Env, kv)
		if _, err := r.Create(context.Background(), spec, RuntimeOpts{}); err == nil {
			t.Errorf("%s: accepted", kv)
		}
		if engine.created != 0 {
			t.Errorf("%s: container created", kv)
		}
	}
}

// ImagePresent tells an absent image (404) from a present one, so a browser
// open can avoid a cold pull inside its time budget.
func TestImagePresent(t *testing.T) {
	engine := newFakeDockerEngine()
	r := newFakeDockerRuntime(t, engine, &captureLogger{})
	if ok, err := r.ImagePresent(context.Background(), "obscura:1"); ok || err != nil {
		t.Fatalf("absent image: present=%t err=%v", ok, err)
	}
	engine.mu.Lock()
	engine.imageLabels = map[string]string{}
	engine.mu.Unlock()
	if ok, err := r.ImagePresent(context.Background(), "obscura:1"); !ok || err != nil {
		t.Fatalf("present image: present=%t err=%v", ok, err)
	}
}

// A browser session's PID 1 must be the connector's session adapter (it runs
// "obscura mcp" plus the egress relay and, as PID 1, sweeps the processes
// that left obscura's group), so it never gets the daemon's init, which
// would take PID 1. Connector containers keep the daemon
// default (Init unset): on a daemon with "init": true, docker-init reaps the
// orphans a cancelled clone leaves in a warm-pool container.
func TestCreateInitOnlyDisabledForBrowserSessions(t *testing.T) {
	for _, tc := range []struct {
		name string
		spec JobSpec
		want *bool
	}{
		{"browser session", browserSessionSpec(), new(bool)},
		{"connector", JobSpec{Tool: "gitleaks", Image: "ghcr.io/oasm-platform/connector-gitleaks:1", ConnectorToken: "exec-tok", WorkerID: "owner-1"}, nil},
	} {
		engine := newFakeDockerEngine()
		r := confinedRuntime(t, engine)
		if _, err := r.Create(context.Background(), tc.spec, RuntimeOpts{}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		var got struct{ HostConfig struct{ Init *bool } }
		if err := json.Unmarshal([]byte(engine.createBody), &got); err != nil {
			t.Fatal(err)
		}
		if (got.HostConfig.Init == nil) != (tc.want == nil) || (got.HostConfig.Init != nil && *got.HostConfig.Init != *tc.want) {
			t.Errorf("%s: Init = %v, want %v", tc.name, fmtBoolPtr(got.HostConfig.Init), fmtBoolPtr(tc.want))
		}
	}
}

func fmtBoolPtr(b *bool) string {
	if b == nil {
		return "unset"
	}
	return strconv.FormatBool(*b)
}

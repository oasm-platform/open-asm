package runtime

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/docker/docker/api/types"
	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/network"
	"github.com/docker/docker/client"
)

func TestDockerRuntimeCreateRequiresImage(t *testing.T) {
	r := &DockerRuntime{}
	_, err := r.Create(context.Background(), JobSpec{Tool: "nuclei"}, RuntimeOpts{})
	if err == nil {
		t.Fatal("expected error when Image is empty")
	}
	msg := strings.ToLower(err.Error())
	if !strings.Contains(msg, "image required") && !strings.Contains(msg, "image") {
		t.Fatalf("expected 'image required' error, got %q", err.Error())
	}
}

func TestDockerRuntimeCreateRequiresTool(t *testing.T) {
	r := &DockerRuntime{}
	_, err := r.Create(context.Background(), JobSpec{Image: "ghcr.io/open-asm/nuclei:1.0.0"}, RuntimeOpts{})
	if err == nil {
		t.Fatal("expected error when Tool is empty")
	}
	msg := strings.ToLower(err.Error())
	if !strings.Contains(msg, "tool required") && !strings.Contains(msg, "tool") {
		t.Fatalf("expected 'tool required' error, got %q", err.Error())
	}
}

func TestDockerRuntimeImplementsInterface(t *testing.T) {
	var _ ExecutionRuntime = (*DockerRuntime)(nil)
}

func TestDockerRuntimeUsesImageNotTool(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	if !strings.Contains(src, "spec.Image") {
		t.Fatalf("docker.go must use spec.Image, source does not contain spec.Image")
	}
	if !strings.Contains(src, "Image: spec.Image") && !strings.Contains(src, "Image:spec.Image") {
		t.Fatalf("docker.go must set container.Config{Image: spec.Image}, not found")
	}
	if strings.Contains(src, "Image: spec.Tool") {
		t.Fatalf("docker.go must not use spec.Tool as image (must use spec.Image)")
	}
}

func TestDockerRuntimeDoesNotExecCLI(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	if strings.Contains(src, "exec.Command") {
		t.Fatalf("docker.go must not use exec.Command (CLI ban)")
	}
	// combined guard: direct docker CLI invocations
	if strings.Contains(src, "\"docker\"") && strings.Contains(src, "exec.Command") {
		t.Fatalf("docker.go must not exec docker binary")
	}
	if strings.Contains(src, "docker run") {
		t.Fatalf("docker.go must not contain 'docker run' string (CLI ban)")
	}
	if strings.Contains(src, "docker ps") {
		t.Fatalf("docker.go must not contain 'docker ps' string (CLI ban)")
	}
}

func TestDockerRuntimeEnvIncludesOASMConfig(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	if !strings.Contains(src, "OASM_CONFIG") {
		t.Fatalf("docker.go must inject OASM_CONFIG env var for Config passthrough")
	}
}

func TestDockerRuntimeEnvOASMConfigConditional(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	// OASM_CONFIG must only be added when Config is non-nil to avoid empty JSON.
	// Check for a conditional guard (if spec.Config != nil, if len(spec.Config) > 0, etc.)
	if !strings.Contains(src, "spec.Config") {
		t.Fatalf("docker.go must reference spec.Config to conditionally inject OASM_CONFIG")
	}
}

func TestDockerRuntimeJobIDUsesSpecJobID(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	// JOB_ID env must be set from spec.JobID, not spec.Tool.
	if !strings.Contains(src, "spec.JobID") {
		t.Fatalf("docker.go must use spec.JobID for JOB_ID env var")
	}
	// The old buggy pattern must be gone.
	if strings.Contains(src, `"JOB_ID="+spec.Tool`) || strings.Contains(src, `"JOB_ID=" + spec.Tool`) {
		t.Fatalf("docker.go must not use spec.Tool for JOB_ID (pre-existing bug)")
	}
}

func TestDockerRuntimeNilConfigNoOASMConfigEnv(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	// Verify that OASM_CONFIG= is NOT unconditionally appended — it must be inside a nil/len check.
	// Find the env=append line with OASM_CONFIG= and ensure it's inside a conditional block.
	lines := strings.Split(src, "\n")
	for i, line := range lines {
		if strings.Contains(line, `"OASM_CONFIG="`) || strings.Contains(line, "OASM_CONFIG=") {
			// Search backward for a conditional (if/else) in preceding 5 lines.
			start := i - 5
			if start < 0 {
				start = 0
			}
			before := strings.Join(lines[start:i], "\n")
			if !strings.Contains(before, "if ") {
				t.Fatalf("OASM_CONFIG= at line %d must be inside an if-block (nil Config should skip env), context: %s", i+1, before)
			}
			return
		}
	}
	t.Fatal("OASM_CONFIG= not found in docker.go source")
}

func TestDockerRuntimeEnvIncludesJobID(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	if !strings.Contains(src, "JOB_ID") {
		t.Fatalf("docker.go must include JOB_ID env var")
	}
}

func TestDockerRuntimeConfigJSONRoundTrip(t *testing.T) {
	// Verify that the json.Marshal pattern used for OASM_CONFIG produces valid JSON.
	cfg := map[string]any{"proxy": true, "rateLimit": float64(50)}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	var roundTrip map[string]any
	if err := json.Unmarshal(b, &roundTrip); err != nil {
		t.Fatalf("json.Unmarshal: %v", err)
	}
	if roundTrip["proxy"] != true {
		t.Fatalf("expected proxy=true after round trip, got %v", roundTrip["proxy"])
	}
}

// Behavioral tests for buildContainerEnv (replaces source-text assertions).

func TestBuildContainerEnvBaseVars(t *testing.T) {
	spec := JobSpec{JobID: "j-123", Tool: "nuclei", TraceID: "tr-456"}
	env := buildContainerEnv(spec, "host:50051", "tok-789", "exec-abc", EgressConfig{})

	assertEnvContains := func(key, want string) {
		t.Helper()
		for _, e := range env {
			if strings.HasPrefix(e, key+"=") {
				if e != key+"="+want {
					t.Fatalf("%s: got %q, want %q", key, e, key+"="+want)
				}
				return
			}
		}
		t.Fatalf("%s not found in env", key)
	}

	assertEnvContains("WORKER_GRPC_ADDR", "host:50051")
	assertEnvContains("WORKER_GRPC_HOST", "host")
	assertEnvContains("WORKER_GRPC_PORT", "50051")
	assertEnvContains("WORKER_TOKEN", "tok-789")
	assertEnvContains("EXECUTION_ID", "exec-abc")
	assertEnvContains("JOB_ID", "j-123")
	assertEnvContains("TOOL", "nuclei")
	assertEnvContains("TRACE_ID", "tr-456")
}

// Per-execution single-use tokens take precedence over the legacy shared
// secret: buildContainerEnv must inject WORKER_TOKEN from spec.ConnectorToken
// when it is set, falling back to the connectorToken parameter otherwise.
func TestBuildContainerEnvPrefersSpecConnectorToken(t *testing.T) {
	spec := JobSpec{JobID: "j-tok", Tool: "nuclei", ConnectorToken: "per-exec-9f2a"}
	env := buildContainerEnv(spec, "host:50051", "legacy-shared", "exec-abc", EgressConfig{})

	found := false
	for _, e := range env {
		if strings.HasPrefix(e, "WORKER_TOKEN=") {
			if e != "WORKER_TOKEN=per-exec-9f2a" {
				t.Fatalf("WORKER_TOKEN = %q, want the per-execution token, got %q", e, "WORKER_TOKEN=per-exec-9f2a")
			}
			found = true
		}
	}
	if !found {
		t.Fatal("WORKER_TOKEN not found in env")
	}
}

// buildContainerEnv must split the resolved dial address into
// WORKER_GRPC_HOST/_PORT for SDKs that need the parts separately, while
// WORKER_GRPC_ADDR stays byte-identical (bracketed IPv6 literals included).
func TestBuildContainerEnvSplitsGrpcHostPort(t *testing.T) {
	spec := JobSpec{JobID: "j-split", Tool: "nuclei", TraceID: "tr-split"}
	cases := []struct {
		name string
		addr string
		host string
		port string
	}{
		{"bracketed IPv6 override", "[fdc4:f303:9324::254]:50051", "fdc4:f303:9324::254", "50051"},
		{"plain hostname", "host.docker.internal:50051", "host.docker.internal", "50051"},
		{"default port flow", "host.docker.internal:26276", "host.docker.internal", "26276"},
		{"plain IPv4", "172.18.0.3:50051", "172.18.0.3", "50051"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := buildContainerEnv(spec, tc.addr, "tok", "exec-1", EgressConfig{})
			got := map[string]string{}
			for _, e := range env {
				k, v, ok := strings.Cut(e, "=")
				if ok {
					got[k] = v
				}
			}
			if got["WORKER_GRPC_ADDR"] != tc.addr {
				t.Fatalf("WORKER_GRPC_ADDR = %q, want %q (must stay verbatim)", got["WORKER_GRPC_ADDR"], tc.addr)
			}
			if got["WORKER_GRPC_HOST"] != tc.host {
				t.Fatalf("WORKER_GRPC_HOST = %q, want %q", got["WORKER_GRPC_HOST"], tc.host)
			}
			if got["WORKER_GRPC_PORT"] != tc.port {
				t.Fatalf("WORKER_GRPC_PORT = %q, want %q", got["WORKER_GRPC_PORT"], tc.port)
			}
		})
	}
}

// A dial address without a port (e.g. a bare service-name override such as
// WORKER_CONNECTOR_ADDR=oasm-worker) emits WORKER_GRPC_HOST only — the port is
// unknown, so no WORKER_GRPC_PORT var is invented.
func TestBuildContainerEnvNoPortAddrEmitsHostOnly(t *testing.T) {
	spec := JobSpec{JobID: "j-noport", Tool: "nuclei", TraceID: "tr-noport"}
	env := buildContainerEnv(spec, "oasm-worker", "tok", "exec-1", EgressConfig{})
	var hostFound bool
	for _, e := range env {
		if strings.HasPrefix(e, "WORKER_GRPC_PORT=") {
			t.Fatalf("no-port addr must not emit WORKER_GRPC_PORT, got %q", e)
		}
		if e == "WORKER_GRPC_HOST=oasm-worker" {
			hostFound = true
		}
	}
	if !hostFound {
		t.Fatal("WORKER_GRPC_HOST=oasm-worker not found in env")
	}
}

func TestBuildContainerEnvOASMConfig(t *testing.T) {
	spec := JobSpec{
		JobID:   "j-cfg",
		Tool:    "subfinder",
		TraceID: "tr-cfg",
		Config:  map[string]any{"proxy": true, "rateLimit": float64(50)},
	}
	env := buildContainerEnv(spec, "", "", "", EgressConfig{})

	var found string
	for _, e := range env {
		if strings.HasPrefix(e, "OASM_CONFIG=") {
			found = e
			break
		}
	}
	if found == "" {
		t.Fatal("OASM_CONFIG not found in env when Config is provided")
	}

	// Parse and verify the JSON content.
	jsonStr := strings.TrimPrefix(found, "OASM_CONFIG=")
	var parsed map[string]any
	if err := json.Unmarshal([]byte(jsonStr), &parsed); err != nil {
		t.Fatalf("OASM_CONFIG is not valid JSON: %v", err)
	}
	if parsed["proxy"] != true {
		t.Fatalf("expected proxy=true in OASM_CONFIG, got %v", parsed["proxy"])
	}
}

// A connector that reads its config from ExecuteJob never gets it in the env,
// where docker inspect, /proc/<pid>/environ and child processes can read it.
func TestBuildContainerEnvKeepsInbandConfigOutOfEnv(t *testing.T) {
	spec := JobSpec{
		JobID:        "j-inband",
		Tool:         "nessus",
		Config:       map[string]any{"apiKey": "secret-key"},
		ConfigInband: true,
	}
	for _, e := range buildContainerEnv(spec, "", "", "", EgressConfig{}) {
		if strings.Contains(e, "secret-key") {
			t.Fatalf("in-band config leaked into the container env: %q", e)
		}
	}
}

func TestBuildContainerEnvNilConfig(t *testing.T) {
	spec := JobSpec{JobID: "j-no", Tool: "nuclei", TraceID: "tr-no"}
	env := buildContainerEnv(spec, "", "", "", EgressConfig{})

	for _, e := range env {
		if strings.HasPrefix(e, "OASM_CONFIG=") {
			t.Fatalf("OASM_CONFIG should NOT be present when Config is nil, got %q", e)
		}
	}
}

// resolveHost precedence tests: explicit arg > WORKER_DOCKER_HOST > DOCKER_HOST > platform default.

func TestResolveHostWindowsDefaultUsesNpipe(t *testing.T) {
	got := resolveHost("", "", "", "windows")
	want := "npipe:////./pipe/docker_engine"
	if got != want {
		t.Fatalf("resolveHost() on windows with no env = %q, want %q (Docker Desktop npipe)", got, want)
	}
}

func TestResolveHostLinuxDefaultUsesUnixSocket(t *testing.T) {
	got := resolveHost("", "", "", "linux")
	want := "unix:///var/run/docker.sock"
	if got != want {
		t.Fatalf("resolveHost() on linux with no env = %q, want %q", got, want)
	}
}

func TestResolveHostPreservesExistingDockerHostEnv(t *testing.T) {
	got := resolveHost("", "tcp://127.0.0.1:2375", "", "windows")
	want := "tcp://127.0.0.1:2375"
	if got != want {
		t.Fatalf("resolveHost() must keep a pre-set DOCKER_HOST (no clobber) = %q, want %q", got, want)
	}
}

func TestResolveHostWorkerDockerHostWinsOverDockerHost(t *testing.T) {
	got := resolveHost("", "tcp://127.0.0.1:2375", "npipe:////./pipe/docker_engine", "linux")
	want := "npipe:////./pipe/docker_engine"
	if got != want {
		t.Fatalf("resolveHost() WORKER_DOCKER_HOST must override DOCKER_HOST = %q, want %q", got, want)
	}
}

func TestResolveHostExplicitHostArgWinsOverAll(t *testing.T) {
	got := resolveHost("tcp://127.0.0.1:2375", "npipe:////./pipe/docker_engine", "unix:///var/run/docker.sock", "windows")
	want := "tcp://127.0.0.1:2375"
	if got != want {
		t.Fatalf("resolveHost() explicit host arg must win over envs = %q, want %q", got, want)
	}
}

// Docker host resolution must never mutate the process environment (a pre-set
// DOCKER_HOST must survive NewDockerRuntime untouched).
func TestDockerRuntimeNeverClobbersDockerHostEnv(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	src := string(data)
	if strings.Contains(src, `os.Setenv("DOCKER_HOST"`) || strings.Contains(src, "os.Setenv(`DOCKER_HOST`") {
		t.Fatalf("docker.go must never Setenv DOCKER_HOST (would clobber a pre-set value)")
	}
}

// Per-job inputs must not be baked into env: a reused warm container keeps its
// first-run env, leaking a stale INPUT_<KEY> into the next job.
func TestBuildContainerEnvNoInputs(t *testing.T) {
	spec := JobSpec{
		JobID:   "j-in",
		Tool:    "nuclei",
		TraceID: "tr-in",
		Inputs:  map[string]any{"target": "example.com", "severity": "high"},
	}
	env := buildContainerEnv(spec, "", "", "", EgressConfig{})

	for _, e := range env {
		if strings.HasPrefix(e, "INPUT_") {
			t.Fatalf("container env must not carry per-job INPUT_* vars (warm-pool leak): %q", e)
		}
	}
}

// --- Connector address resolution (auto-derive WORKER_GRPC_ADDR) ---

// stubInspector implements dockerInspector with canned responses.
// Unconfigured handlers report an error, so tests can assert a code path was
// NOT taken by registering handlers that t.Fatal on invocation.
type stubInspector struct {
	containerInspect func(ctx context.Context, id string) (container.InspectResponse, error)
	networkInspect   func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error)
	serverVersion    func(ctx context.Context) (types.Version, error)
}

func (s *stubInspector) ContainerInspect(ctx context.Context, id string) (container.InspectResponse, error) {
	if s.containerInspect == nil {
		return container.InspectResponse{}, errors.New("stub: ContainerInspect not configured")
	}
	return s.containerInspect(ctx, id)
}

func (s *stubInspector) NetworkInspect(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
	if s.networkInspect == nil {
		return network.Inspect{}, errors.New("stub: NetworkInspect not configured")
	}
	return s.networkInspect(ctx, id, opts)
}

func (s *stubInspector) ServerVersion(ctx context.Context) (types.Version, error) {
	if s.serverVersion == nil {
		return types.Version{}, errors.New("stub: ServerVersion not configured")
	}
	return s.serverVersion(ctx)
}

func mustResolveConnectorAddr(t *testing.T, di dockerInspector, hostname, override string, port int, goos string) string {
	t.Helper()
	addr, err := resolveConnectorAddr(context.Background(), di, hostname, override, port, goos)
	if err != nil {
		t.Fatalf("resolveConnectorAddr: %v", err)
	}
	return addr
}

// Regression: cfg.ConnectorAddr "0.0.0.0:50051" used to leak verbatim into
// containers, and 0.0.0.0 from inside a container resolves to its own loopback.
func TestResolveConnectorAddrExplicitOverride(t *testing.T) {
	di := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			t.Fatal("override must win: ContainerInspect must not be called")
			return container.InspectResponse{}, nil
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			t.Fatal("override must win: NetworkInspect must not be called")
			return network.Inspect{}, nil
		},
	}
	got := mustResolveConnectorAddr(t, di, "deadbeef", "10.0.0.9:9999", 50051, "linux")
	if got != "10.0.0.9:9999" {
		t.Fatalf("override = %q, want %q", got, "10.0.0.9:9999")
	}
}

// Worker itself running inside docker (e.g. compose): its container is
// inspectable by hostname and reachable from spawned containers (nil network =
// default bridge) via its bridge IP.
func TestResolveConnectorAddrSelfContainer(t *testing.T) {
	di := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			if id != "worker-container-id" {
				t.Fatalf("ContainerInspect(%q), want hostname %q", id, "worker-container-id")
			}
			return container.InspectResponse{
				NetworkSettings: &container.NetworkSettings{
					Networks: map[string]*network.EndpointSettings{
						"bridge": {IPAddress: "172.18.0.3"},
					},
				},
			}, nil
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			t.Fatal("self IP found: NetworkInspect must not be called")
			return network.Inspect{}, nil
		},
	}
	got := mustResolveConnectorAddr(t, di, "worker-container-id", "", 50051, "linux")
	if got != "172.18.0.3:50051" {
		t.Fatalf("self-container addr = %q, want %q", got, "172.18.0.3:50051")
	}
}

// Docker Desktop (windows/darwin) exposes the host via host.docker.internal —
// built-in name, no host-gateway ExtraHosts needed, so ServerVersion is never
// consulted on these OSes.
func TestResolveConnectorAddrDockerDesktop(t *testing.T) {
	for _, goos := range []string{"windows", "darwin"} {
		di := &stubInspector{
			containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
				return container.InspectResponse{}, errors.New("hostname is not a container")
			},
			serverVersion: func(ctx context.Context) (types.Version, error) {
				t.Fatal("desktop host.docker.internal is built-in: ServerVersion must not be called")
				return types.Version{}, nil
			},
		}
		got := mustResolveConnectorAddr(t, di, "my-laptop", "", 50051, goos)
		if got != "host.docker.internal:50051" {
			t.Fatalf("goos %s: addr = %q, want %q", goos, got, "host.docker.internal:50051")
		}
	}
}

// Linux native docker pre-dating host-gateway support (API < 1.41 / Engine <
// 20.10): no host.docker.internal mapping can be added, so spawned containers
// on the bridge network dial the bridge gateway, whose address is reachable
// from them.
func TestResolveConnectorAddrLinuxBridgeGateway(t *testing.T) {
	di := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			return container.InspectResponse{}, errors.New("hostname is not a container")
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			if id != "bridge" {
				t.Fatalf("NetworkInspect(%q), want %q", id, "bridge")
			}
			return network.Inspect{
				IPAM: network.IPAM{Config: []network.IPAMConfig{{Gateway: "172.18.0.1"}}},
			}, nil
		},
		serverVersion: func(ctx context.Context) (types.Version, error) {
			return types.Version{APIVersion: "1.40"}, nil
		},
	}
	got := mustResolveConnectorAddr(t, di, "my-server", "", 50051, "linux")
	if got != "172.18.0.1:50051" {
		t.Fatalf("bridge gateway addr = %q, want %q", got, "172.18.0.1:50051")
	}
}

// Linux, engine version unreadable and bridge network uninspectable → default
// gateway fallback (host-gateway support cannot be assumed).
func TestResolveConnectorAddrLinuxFallback(t *testing.T) {
	di := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			return container.InspectResponse{}, errors.New("hostname is not a container")
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			return network.Inspect{}, errors.New("bridge network not found")
		},
	}
	got := mustResolveConnectorAddr(t, di, "my-server", "", 50051, "linux")
	if got != "172.17.0.1:50051" {
		t.Fatalf("fallback addr = %q, want %q", got, "172.17.0.1:50051")
	}
}

// The address stored on the runtime (resolved at construction) is what lands in
// WORKER_GRPC_ADDR — never the old raw 0.0.0.0 default.
func TestBuildContainerEnvUsesResolvedAddr(t *testing.T) {
	r := NewDockerRuntimeWithClient(nil, "172.18.0.3:50051", "tok")
	env := buildContainerEnv(JobSpec{JobID: "j-1", Tool: "nuclei", TraceID: "t-1"}, r.connectorAddr, r.connectorToken, "e-1", EgressConfig{})

	found := false
	for _, e := range env {
		if strings.HasPrefix(e, "WORKER_GRPC_ADDR=") {
			found = true
			if e != "WORKER_GRPC_ADDR=172.18.0.3:50051" {
				t.Fatalf("WORKER_GRPC_ADDR = %q, want resolved addr %q", e, "WORKER_GRPC_ADDR=172.18.0.3:50051")
			}
		}
		if strings.Contains(e, "0.0.0.0") {
			t.Fatalf("container env must not contain 0.0.0.0 (unreachable from containers), got %q", e)
		}
	}
	if !found {
		t.Fatal("WORKER_GRPC_ADDR missing from container env")
	}
}

// Source guard (established style in this file): the bad hardcoded default must
// never sneak back in.
func TestDockerRuntimeNoHardcodedZeroAddr(t *testing.T) {
	data, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	if strings.Contains(string(data), "0.0.0.0:50051") {
		t.Fatal("docker.go must not hardcode 0.0.0.0:50051 — connector addr must be auto-derived")
	}
}

// --- lifecycle logging ---

// captureLogger records Info/Warning lines for asserting runtime logs.
type captureLogger struct {
	mu     sync.Mutex
	levels []string
	lines  []string
}

func (c *captureLogger) Info(msg string, args ...any) { c.add("info", msg, args...) }
func (c *captureLogger) Warning(msg string, args ...any) {
	c.add("warning", msg, args...)
}

func (c *captureLogger) add(level, msg string, args ...any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.levels = append(c.levels, level)
	c.lines = append(c.lines, fmt.Sprintf(msg, args...))
}

func (c *captureLogger) all() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	cp := make([]string, len(c.lines))
	copy(cp, c.lines)
	return cp
}

func (c *captureLogger) find(substr string) (string, bool) {
	for _, l := range c.all() {
		if strings.Contains(l, substr) {
			return l, true
		}
	}
	return "", false
}

// fakeDockerEngine is a minimal Docker Engine API server covering the
// endpoints DockerRuntime.Create/Stop/Cleanup touch. It uses a fixed API
// version on the client side, so no version negotiation or /_ping is needed.
type fakeDockerEngine struct {
	mu             sync.Mutex
	containerID    string
	pulled         int
	created        int
	started        int
	stopped        int
	removed        int
	removeErr      error
	running        bool // container state as the engine sees it
	createBody     string
	createName     string              // name of the most recent create attempt
	createNames    []string            // every create attempt name, in order
	createConflict bool                // fail the next create with HTTP 409, then clear
	health         string              // State.Health.Status, "" = no healthcheck
	status         string              // State.Status
	exitCode       int                 // State.ExitCode
	oomKilled      bool                // State.OOMKilled
	startedAt      string              // State.StartedAt (RFC3339)
	finishedAt     string              // State.FinishedAt (RFC3339)
	logOutput      string              // payload for the container logs stream
	logRaw         []byte              // verbatim bytes for the logs stream (raw/TTY); when set, served without a multiplex header
	labels         map[string]string   // Config.Labels of the created container
	exists         bool                // a container currently exists in the engine (inspect/list 404 when false)
	imageLabels    map[string]string   // Config.Labels returned by ImageInspect; nil = 404 (image absent)
	pullStream     string              // body of the pull response; "" = a single "pull complete" frame
	list           []container.Summary // seeded GET /containers/json response (orphan reconcile)
	listCalls      int                 // ContainerList requests served
	listFilters    string              // filters query param of the last list request
	removeIDs      []string            // container IDs from DELETE requests, in order
	networks       map[string]string   // NetworkSettings.Networks: name -> IPAddress
}

func newFakeDockerEngine() *fakeDockerEngine {
	return &fakeDockerEngine{
		containerID: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
	}
}

func (f *fakeDockerEngine) handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// The docker client bakes the API version into the path (/v1.44/...).
		const vPrefix = "/v1.44"
		path := r.URL.Path
		if strings.HasPrefix(path, vPrefix) {
			path = strings.TrimPrefix(path, vPrefix)
		}
		switch {
		case r.Method == http.MethodPost && strings.HasPrefix(path, "/images/create"):
			f.mu.Lock()
			f.pulled++
			body := f.pullStream
			f.mu.Unlock()
			if body == "" {
				body = `{"status":"pull complete"}`
			}
			w.WriteHeader(http.StatusOK)
			fmt.Fprint(w, body)
		case r.Method == http.MethodPost && path == "/containers/create":
			body, _ := io.ReadAll(r.Body)
			f.mu.Lock()
			f.created++
			id := f.containerID
			f.createBody = string(body)
			f.createName = r.URL.Query().Get("name")
			f.createNames = append(f.createNames, f.createName)
			conflict := f.createConflict
			f.createConflict = false
			var createReq struct {
				Labels map[string]string `json:"Labels"`
			}
			_ = json.Unmarshal(body, &createReq)
			f.labels = createReq.Labels
			f.exists = true
			f.mu.Unlock()
			if conflict {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				fmt.Fprint(w, `{"message":"Conflict. The container name is already in use"}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			fmt.Fprintf(w, `{"Id":%q}`, id)
		case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/start"):
			f.mu.Lock()
			f.started++
			f.running = true
			f.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/stop"):
			f.mu.Lock()
			f.stopped++
			f.running = false
			f.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && path == "/containers/json":
			// ContainerList (startup orphan reconcile). MUST precede the
			// inspect case below: "/containers/json" also matches its
			// "/containers/" prefix + "/json" suffix.
			f.mu.Lock()
			f.listCalls++
			f.listFilters = r.URL.Query().Get("filters")
			seeded := f.list
			f.mu.Unlock()
			items := applyLabelFilter(seeded, f.listFilters)
			if items == nil {
				items = []container.Summary{}
			}
			b, mErr := json.Marshal(items)
			if mErr != nil {
				http.Error(w, mErr.Error(), http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(b)
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/json"):
			f.mu.Lock()
			running := f.running
			id := f.containerID
			health := f.health
			status := f.status
			exitCode := f.exitCode
			oomKilled := f.oomKilled
			startedAt := f.startedAt
			finishedAt := f.finishedAt
			labels := f.labels
			networks := f.networks
			f.mu.Unlock()
			nets := map[string]map[string]string{}
			for name, ip := range networks {
				nets[name] = map[string]string{"IPAddress": ip}
			}
			netsJSON, _ := json.Marshal(nets)
			healthJSON := ""
			if health != "" {
				healthJSON = fmt.Sprintf(`,"Health":{"Status":%q}`, health)
			}
			labelsJSON := "null"
			if len(labels) > 0 {
				b, _ := json.Marshal(labels)
				labelsJSON = string(b)
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"Id":%q,"State":{"Running":%t,"Status":%q,"ExitCode":%d,"OOMKilled":%t,"StartedAt":%q,"FinishedAt":%q%s},"Config":{"Labels":%s},"NetworkSettings":{"Networks":%s}}`, id, running, status, exitCode, oomKilled, startedAt, finishedAt, healthJSON, labelsJSON, netsJSON)
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/logs"):
			// ContainerLogs with ShowStdout+ShowStderr returns a multiplexed
			// stream (8-byte header: stream byte + uint32 BE length, then
			// payload) — except for TTY containers, which get a raw stream
			// with no headers. logRaw forces the raw form verbatim so tests
			// can exercise corrupt/TTY streams; otherwise the multiplexed form
			// is served.
			f.mu.Lock()
			out := f.logOutput
			raw := f.logRaw
			f.mu.Unlock()
			w.Header().Set("Content-Type", "application/vnd.docker.raw-stream")
			w.WriteHeader(http.StatusOK)
			if len(raw) > 0 {
				_, _ = w.Write(raw)
			} else {
				hdr := make([]byte, 8)
				hdr[0] = 1 // stdout
				binary.BigEndian.PutUint32(hdr[4:], uint32(len(out)))
				_, _ = w.Write(hdr)
				_, _ = w.Write([]byte(out))
			}
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			// Follow:true — hold the stream open until the client goes away.
			<-r.Context().Done()
		case r.Method == http.MethodDelete && strings.HasPrefix(path, "/containers/"):
			f.mu.Lock()
			f.removed++
			f.removeIDs = append(f.removeIDs, strings.TrimPrefix(path, "/containers/"))
			removeErr := f.removeErr
			f.mu.Unlock()
			if removeErr != nil {
				http.Error(w, removeErr.Error(), http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/images/") && strings.HasSuffix(path, "/json"):
			// ImageInspect — only returns labels when imageLabels is set;
			// nil means image absent (404), keeping existing test behaviour.
			f.mu.Lock()
			labels := f.imageLabels
			f.mu.Unlock()
			if labels == nil {
				http.NotFound(w, r)
				return
			}
			labelsJSON := "null"
			if len(labels) > 0 {
				b, _ := json.Marshal(labels)
				labelsJSON = string(b)
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"Id":"sha256:abc123","Config":{"Labels":%s}}`, labelsJSON)
		case r.Method == http.MethodDelete && strings.HasPrefix(path, "/volumes/"):
			// VolumeRemove — best-effort in production, always 204 in tests.
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}
}

// newFakeDockerRuntime spins up the fake engine and returns a runtime bound to
// it with the given capture logger wired.
func newFakeDockerRuntime(t *testing.T, engine *fakeDockerEngine, log *captureLogger) *DockerRuntime {
	t.Helper()
	ts := httptest.NewServer(engine.handler())
	t.Cleanup(ts.Close)
	cli, err := client.NewClientWithOpts(client.WithHost(ts.URL), client.WithVersion("1.44"))
	if err != nil {
		t.Fatalf("docker client: %v", err)
	}
	r := NewDockerRuntimeWithClient(cli, "172.18.0.3:50051", "tok")
	r.SetLogger(log)
	return r
}

func TestCreateLogsLifecycleSteps(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	h, err := r.Create(context.Background(), JobSpec{
		Tool:    "nuclei",
		Image:   "ghcr.io/open-asm/nuclei:1.0",
		JobID:   "job-1",
		TraceID: "tr-1",
	}, RuntimeOpts{})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if h.ID == "" || h.ID != engine.containerID {
		t.Fatalf("unexpected container ID %q, want %q", h.ID, engine.containerID)
	}

	lines := log.all()
	if len(lines) != 4 {
		t.Fatalf("expected exactly 4 lifecycle log lines, got %d: %v", len(lines), lines)
	}

	// 1: pull start — the operator sees the pull begin instead of a silent gap
	// between job start and container created.
	if !strings.Contains(lines[0], "docker: pulling image:") || !strings.Contains(lines[0], "ghcr.io/open-asm/nuclei:1.0") {
		t.Fatalf("pull-start line = %q", lines[0])
	}
	// 2: image pull done.
	if !strings.Contains(lines[1], "docker: image pull done:") || !strings.Contains(lines[1], "ghcr.io/open-asm/nuclei:1.0") {
		t.Fatalf("pull line = %q", lines[1])
	}
	// 3: container created — carries exec/job/tool/grpc identity.
	for _, want := range []string{
		"docker: container created:", "exec=", "job=job-1", "tool=nuclei", "grpc=172.18.0.3:50051",
	} {
		if !strings.Contains(lines[2], want) {
			t.Fatalf("created line %q missing %q", lines[2], want)
		}
	}
	// 4: container started — same exec identity as created.
	if !strings.Contains(lines[3], "docker: container started:") || !strings.Contains(lines[3], "job=job-1") {
		t.Fatalf("started line = %q", lines[3])
	}
	execOf := func(line string) string {
		start := strings.Index(line, "exec=")
		if start < 0 {
			return ""
		}
		rest := line[start+len("exec="):]
		if i := strings.Index(rest, " "); i >= 0 {
			rest = rest[:i]
		}
		return rest
	}
	if execOf(lines[2]) == "" || execOf(lines[2]) != execOf(lines[3]) {
		t.Fatalf("started line must reuse the created exec identity: %q vs %q", lines[2], lines[3])
	}
	execID := execOf(lines[3])
	if len(execID) != 32 {
		t.Fatalf("exec identity %q must be a 32-hex execution id", execID)
	}

	// Engine received exactly one of each call.
	if engine.pulled != 1 || engine.created != 1 || engine.started != 1 {
		t.Fatalf("engine calls: pulled=%d created=%d started=%d, want 1 each", engine.pulled, engine.created, engine.started)
	}
}

func TestStopLogsStoppingContainer(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	if err := r.Cancel(context.Background(), Handle{ID: engine.containerID}); err != nil {
		t.Fatalf("Cancel: %v", err)
	}

	line, ok := log.find("docker: stopping container")
	if !ok {
		t.Fatalf("expected 'docker: stopping container' log, got %v", log.all())
	}
	if !strings.Contains(line, engine.containerID) {
		t.Fatalf("stopping line must carry the container ID: %q", line)
	}
	if engine.stopped != 1 {
		t.Fatalf("expected 1 stop call, got %d", engine.stopped)
	}
}

func TestCleanupLogsRemoveFailureAsWarning(t *testing.T) {
	engine := newFakeDockerEngine()
	engine.removeErr = errors.New("container already gone")
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	// Cleanup must keep its nil-error contract even when remove fails.
	if err := r.Cleanup(context.Background(), Handle{ID: engine.containerID}); err != nil {
		t.Fatalf("Cleanup must still return nil on remove error, got %v", err)
	}

	line, ok := log.find("docker: removed container")
	if !ok {
		t.Fatalf("expected 'docker: removed container' log, got %v", log.all())
	}
	if !strings.Contains(line, "container already gone") {
		t.Fatalf("remove-failure warning must include the error: %q", line)
	}
	if len(log.levels) != 1 || log.levels[0] != "warning" {
		t.Fatalf("remove failure must be logged as warning, got %v", log.levels)
	}
	if engine.removed != 1 {
		t.Fatalf("expected 1 remove call, got %d", engine.removed)
	}
}

func TestCleanupLogsSuccessfulRemove(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	if err := r.Cleanup(context.Background(), Handle{ID: engine.containerID}); err != nil {
		t.Fatalf("Cleanup: %v", err)
	}

	line, ok := log.find("docker: removed container")
	if !ok {
		t.Fatalf("expected 'docker: removed container' log, got %v", log.all())
	}
	if !strings.Contains(line, engine.containerID) {
		t.Fatalf("removed line must carry the container ID: %q", line)
	}
}

// Create must prefer the execID passed in the spec (Manager's exec-N) over a
// freshly generated hex id, so EXECUTION_ID in the container env matches the
// ID the proxy queues ExecuteJob under — otherwise the pending job never
// flushes on connector registration.
func TestCreateUsesPassedExecID(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	h, err := r.Create(context.Background(), JobSpec{
		Tool:   "nuclei",
		Image:  "ghcr.io/open-asm/nuclei:1.0",
		JobID:  "job-1",
		ExecID: "exec-7",
	}, RuntimeOpts{})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Log lines must carry the passed-in execID, not a random hex.
	for _, line := range log.all() {
		if strings.Contains(line, "exec=") && !strings.Contains(line, "exec=exec-7") {
			t.Fatalf("lifecycle log must carry exec=exec-7, got %q", line)
		}
	}

	// EXECUTION_ID env must be the passed-in ID (env entries serialize as K=V).
	if !strings.Contains(engine.createBody, `"EXECUTION_ID=exec-7"`) {
		t.Fatalf("create body must set EXECUTION_ID=exec-7, got %s", engine.createBody)
	}

	// Handle carries the exec id label for debugging.
	if h.Labels["exec_id"] != "exec-7" {
		t.Fatalf("expected Handle label exec_id=exec-7, got %v", h.Labels)
	}
}

// DockerRuntime.Start must be idempotent: Create already starts the container,
// and Manager.Submit calls Start right after Create. A second ContainerStart on
// a running container (double-start) must be skipped.
func TestStartIdempotentWhenAlreadyRunning(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	// Create starts the container (engine.running becomes true).
	h, err := r.Create(context.Background(), JobSpec{
		Tool:  "nuclei",
		Image: "ghcr.io/open-asm/nuclei:1.0",
		JobID: "job-1",
	}, RuntimeOpts{})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// The Manager-level second Start must be a no-op.
	if err := r.Start(context.Background(), h); err != nil {
		t.Fatalf("Start on a running container must not error: %v", err)
	}
	if engine.started != 1 {
		t.Fatalf("expected exactly 1 start call (from Create), got %d — double-start", engine.started)
	}
}

// A container that is NOT running must still be started by Start (inspect
// first, start when stopped).
func TestStartStartsStoppedContainer(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	// Container exists but was never started.
	if err := r.Start(context.Background(), Handle{ID: engine.containerID}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if engine.started != 1 {
		t.Fatalf("expected 1 start call on a stopped container, got %d", engine.started)
	}
}

// Inspect must surface the container's health state and exit code so the
// worker health monitor can detect unhealthy / crashed containers.
func TestInspectReadsHealthAndExitCode(t *testing.T) {
	engine := newFakeDockerEngine()
	engine.health = "unhealthy"
	engine.status = "exited"
	engine.exitCode = 42
	engine.oomKilled = true
	engine.startedAt = "2026-09-24T08:00:00Z"
	engine.finishedAt = "2026-09-24T08:05:00Z"
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	res, err := r.Inspect(context.Background(), Handle{ID: engine.containerID})
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if res.Health != "unhealthy" {
		t.Fatalf("expected Health=unhealthy, got %q", res.Health)
	}
	if res.ExitCode != 42 {
		t.Fatalf("expected ExitCode=42, got %d", res.ExitCode)
	}
	if res.Status != "exited" || !res.OOMKilled {
		t.Fatalf("expected exited/OOM state, got status=%q oom=%t", res.Status, res.OOMKilled)
	}
	if res.StartedAt.IsZero() || res.FinishedAt.IsZero() {
		t.Fatalf("expected inspect timestamps, got started=%v finished=%v", res.StartedAt, res.FinishedAt)
	}

	// A container without a healthcheck must report empty Health (unknown).
	engine.health = ""
	res, err = r.Inspect(context.Background(), Handle{ID: engine.containerID})
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if res.Health != "" {
		t.Fatalf("expected empty Health without healthcheck, got %q", res.Health)
	}
}

// Logs must stream the container log (multiplexed stdout+stderr demuxed into
// lines) until the context is cancelled.
func TestLogsStreamsContainerLines(t *testing.T) {
	engine := newFakeDockerEngine()
	engine.logOutput = "nuclei: scan started\nnuclei: probe 443 open\n"
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := r.Logs(ctx, Handle{ID: engine.containerID})
	if err != nil {
		t.Fatalf("Logs: %v", err)
	}

	got := []string{}
	deadline := time.After(3 * time.Second)
	for len(got) < 2 {
		select {
		case line, ok := <-ch:
			if !ok {
				t.Fatalf("logs channel closed before all lines arrived, got %v", got)
			}
			got = append(got, string(line))
		case <-deadline:
			t.Fatalf("timeout waiting for log lines, got %v", got)
		}
	}
	if got[0] != "nuclei: scan started" || got[1] != "nuclei: probe 443 open" {
		t.Fatalf("unexpected log lines: %v", got)
	}

	// Cancelling the context must close the stream (no goroutine leak).
	cancel()
	select {
	case _, ok := <-ch:
		if ok {
			t.Fatal("expected channel closed after ctx cancel")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("logs channel did not close after ctx cancel")
	}
}

// Logs must terminate the stream when the context is cancelled even when the
// container never produces output.
func TestLogsStopsOnContextCancel(t *testing.T) {
	engine := newFakeDockerEngine() // no logOutput: stream holds open (follow)
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	ctx, cancel := context.WithCancel(context.Background())
	ch, err := r.Logs(ctx, Handle{ID: engine.containerID})
	if err != nil {
		t.Fatalf("Logs: %v", err)
	}

	cancel()
	select {
	case _, ok := <-ch:
		if ok {
			t.Fatal("expected channel closed after ctx cancel")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("logs channel did not close after ctx cancel")
	}
}

// dockerNameRe is Docker's container name charset: alphanumeric start, then
// [a-zA-Z0-9_.-].
var dockerNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)

// Docker Engine 27+ assigns the default bridge an IPv6 ULA (fdc4:...) in
// addition to the IPv4 gateway. Containers on the bridge have no IPv6 route, so
// on engines without host-gateway support (API < 1.41) auto-derive must pick
// the IPv4 gateway even when IPv6 entries sort first in IPAM.Config.
func TestResolvePrefersIPv4Gateway(t *testing.T) {
	di := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			return container.InspectResponse{}, errors.New("hostname is not a container")
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			return network.Inspect{
				IPAM: network.IPAM{Config: []network.IPAMConfig{
					{Gateway: "fdc4:f303:9324::254"}, // IPv6 ULA — first, unreachable from containers
					{Gateway: "172.18.0.1"},
				}},
			}, nil
		},
		serverVersion: func(ctx context.Context) (types.Version, error) {
			return types.Version{APIVersion: "1.40"}, nil
		},
	}
	got := mustResolveConnectorAddr(t, di, "my-server", "", 50051, "linux")
	if got != "172.18.0.1:50051" {
		t.Fatalf("bridge gateway addr = %q, want IPv4 %q (not IPv6 %q)", got, "172.18.0.1:50051", "[fdc4:f303:9324::254]:50051")
	}
}

// An IPv6-only bridge gateway must never be auto-selected — the container
// cannot route to it ("network is unreachable"). The only supported IPv6 dial
// path is an explicit override, which is used as-is (precedence rule 1).
// Exercised here on an engine without host-gateway support so the gateway
// chain is what resolves.
func TestResolveSkipsIPv6UnlessExplicitOverride(t *testing.T) {
	di6 := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			return container.InspectResponse{}, errors.New("hostname is not a container")
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			return network.Inspect{
				IPAM: network.IPAM{Config: []network.IPAMConfig{{Gateway: "fdc4:f303:9324::254"}}},
			}, nil
		},
		serverVersion: func(ctx context.Context) (types.Version, error) {
			return types.Version{APIVersion: "1.40"}, nil
		},
	}
	got := mustResolveConnectorAddr(t, di6, "my-server", "", 50051, "linux")
	if got != "172.17.0.1:50051" {
		t.Fatalf("IPv6-only gateway must not be auto-selected: got %q, want %q", got, "172.17.0.1:50051")
	}

	// Explicit override (as-is, no port re-writing) still wins.
	got = mustResolveConnectorAddr(t, di6, "my-server", "[fdc4:f303:9324::254]:50051", 50051, "linux")
	if got != "[fdc4:f303:9324::254]:50051" {
		t.Fatalf("explicit IPv6 override must be used as-is, got %q", got)
	}
}

// supportsHostGateway: only API >= 1.41 (Docker Engine 20.10+) resolves the
// special host-gateway value in ExtraHosts. Anything unreadable is treated as
// unsupported so the caller falls back to the bridge gateway.
func TestSupportsHostGateway(t *testing.T) {
	cases := []struct {
		api  string
		want bool
	}{
		{"1.40", false},   // Engine 19.03 — pre-host-gateway
		{"1.41", true},    // Engine 20.10 — host-gateway introduced
		{"1.44", true},    // modern
		{"2.0", true},     // future API major
		{"", false},       // unreadable
		{"1.4", false},    // incomplete minor
		{"1.41.0", false}, // non-canonical form, treated conservatively
	}
	for _, c := range cases {
		if got := supportsHostGateway(c.api); got != c.want {
			t.Fatalf("supportsHostGateway(%q) = %t, want %t", c.api, got, c.want)
		}
	}
}

// Host-terminal linux worker on a host-gateway-capable engine (API >= 1.41):
// resolveConnectorAddr returns the stable host.docker.internal name — the
// mapping is guaranteed by the host-gateway ExtraHosts entry Create adds, so
// no bridge inspection is needed.
func TestResolveConnectorAddrLinuxHostTerminalUsesHostGateway(t *testing.T) {
	di := &stubInspector{
		containerInspect: func(ctx context.Context, id string) (container.InspectResponse, error) {
			return container.InspectResponse{}, errors.New("hostname is not a container")
		},
		networkInspect: func(ctx context.Context, id string, opts network.InspectOptions) (network.Inspect, error) {
			t.Fatal("host.docker.internal wins: NetworkInspect must not be called")
			return network.Inspect{}, nil
		},
		serverVersion: func(ctx context.Context) (types.Version, error) {
			return types.Version{APIVersion: "1.41"}, nil
		},
	}
	got := mustResolveConnectorAddr(t, di, "my-server", "", 50051, "linux")
	if got != "host.docker.internal:50051" {
		t.Fatalf("linux host-terminal addr = %q, want %q", got, "host.docker.internal:50051")
	}
}

func TestCreateUsesOasmPrefixName(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	// Naming: oasm-<tool-slug>-<registry-slug>-<rand4> — the tool slug reads
	// well in `docker ps`, the registry slug groups by source, and the exec id
	// is deliberately absent (pooled containers are reused across executions).
	if _, err := r.Create(context.Background(), JobSpec{
		Tool:    "Nuclei Scanner",
		Image:   "ghcr.io/open-asm/nuclei:1.0",
		JobID:   "job-1",
		ExecID:  "exec-7",
		PoolKey: "ghcr.io/open-asm/nuclei:1.0",
	}, RuntimeOpts{}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	name := engine.createName
	if !strings.HasPrefix(name, "oasm-") {
		t.Fatalf("container name %q must start with oasm-", name)
	}
	if !dockerNameRe.MatchString(name) {
		t.Fatalf("container name %q violates Docker name charset %s", name, dockerNameRe)
	}
	if !strings.Contains(name, "nuclei-scanner") {
		t.Fatalf("container name %q must contain the sanitized tool name", name)
	}
	if !strings.Contains(name, "ghcr-io") {
		t.Fatalf("container name %q must contain the registry slug (ghcr.io → ghcr-io)", name)
	}
	if strings.Contains(name, "exec-7") {
		t.Fatalf("container name %q must NOT carry the exec id (pooled naming by pool key)", name)
	}
}

func TestCreateUsesRegistrySlugInName(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	if _, err := r.Create(context.Background(), JobSpec{
		Tool:    "nuclei",
		Image:   "ghcr.io/open-asm/nuclei:1.0",
		JobID:   "job-1",
		ExecID:  "exec-1",
		PoolKey: "library/nuclei",
	}, RuntimeOpts{}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// A bare "library/nuclei" carries no registry host → Docker Hub.
	if !strings.Contains(engine.createName, "docker-io") {
		t.Fatalf("name %q must carry the registry slug (library/nuclei → docker-io)", engine.createName)
	}
	if strings.Contains(engine.createName, "library-") {
		t.Fatalf("name %q must not embed the image repository path", engine.createName)
	}
}

func TestCreateLabelsPoolKeyAndLastUsed(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	if _, err := r.Create(context.Background(), JobSpec{
		Tool:    "nuclei",
		Image:   "ghcr.io/open-asm/nuclei:1.0",
		JobID:   "job-1",
		ExecID:  "exec-1",
		PoolKey: "library/nuclei",
	}, RuntimeOpts{}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	if engine.labels["oasm.pool_key"] != "library/nuclei" {
		t.Fatalf("label oasm.pool_key = %q, want library/nuclei (prune filter)", engine.labels["oasm.pool_key"])
	}
	if _, ok := engine.labels["oasm.last_used"]; !ok {
		t.Fatal("label oasm.last_used must be set (sweeper info)")
	}
}

// Every connector container must carry the host.docker.internal:host-gateway
// ExtraHosts entry so the auto-derived dial address resolves on Linux hosts
// (Engine 20.10+ maps host-gateway to the host). Docker Desktop already maps
// the name; the extra entry is harmless there, so it is added unconditionally.
func TestCreateAddsHostGatewayExtraHosts(t *testing.T) {
	engine := newFakeDockerEngine()
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	if _, err := r.Create(context.Background(), JobSpec{
		Tool:  "nuclei",
		Image: "ghcr.io/open-asm/nuclei:1.0",
		JobID: "job-1",
	}, RuntimeOpts{}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	if !strings.Contains(engine.createBody, "ExtraHosts") {
		t.Fatalf("create body must include ExtraHosts, got: %s", engine.createBody)
	}
	if !strings.Contains(engine.createBody, "host.docker.internal:host-gateway") {
		t.Fatalf("create body must map host.docker.internal to host-gateway, got: %s", engine.createBody)
	}
}

// A 409 Conflict on create (stale container holding the tool/exec name) must
// retry once with a fresh random suffix and succeed.
func TestCreateRetriesOn409NameConflict(t *testing.T) {
	engine := newFakeDockerEngine()
	engine.createConflict = true // first create fails with 409
	log := &captureLogger{}
	r := newFakeDockerRuntime(t, engine, log)

	h, err := r.Create(context.Background(), JobSpec{
		Tool:   "nuclei",
		Image:  "ghcr.io/open-asm/nuclei:1.0",
		JobID:  "job-1",
		ExecID: "exec-7",
	}, RuntimeOpts{})
	if err != nil {
		t.Fatalf("Create with name conflict must retry and succeed: %v", err)
	}
	if engine.created != 2 {
		t.Fatalf("expected 2 create calls (1 conflict + 1 retry), got %d", engine.created)
	}
	if h.ID != engine.containerID {
		t.Fatalf("unexpected container ID %q, want %q", h.ID, engine.containerID)
	}
	if len(engine.createNames) != 2 {
		t.Fatalf("expected 2 recorded names, got %v", engine.createNames)
	}
	for _, n := range engine.createNames {
		if !strings.HasPrefix(n, "oasm-") || !dockerNameRe.MatchString(n) {
			t.Fatalf("bad retry name %q", n)
		}
	}
	if engine.createNames[0] == engine.createNames[1] {
		t.Fatalf("retry must use a fresh random suffix, both attempts named %q", engine.createNames[0])
	}
	if engine.started != 1 {
		t.Fatalf("expected container to start once after successful create, got %d", engine.started)
	}
}

// The explicit connectorAddr must flow from NewDockerRuntime into the dial
// address containers use. client.go passes cfg.ConnectorAddr (populated from
// WORKER_CONNECTOR_ADDR by viper); previously only the process env was read.
// NewDockerRuntime builds a lazy client and resolves the override before any
// daemon call, so this works without a Docker engine.
func TestConnectorAddrOverridePlumbing(t *testing.T) {
	t.Setenv("WORKER_CONNECTOR_ADDR", "") // isolate the explicit-arg path
	d, err := NewDockerRuntime("", "10.0.0.9:9999", 50051, "tok", "")
	if err != nil {
		t.Fatalf("NewDockerRuntime: %v", err)
	}
	if d.connectorAddr != "10.0.0.9:9999" {
		t.Fatalf("connectorAddr = %q, want explicit arg %q", d.connectorAddr, "10.0.0.9:9999")
	}
}

// Precedence: an empty connectorAddr arg falls back to the WORKER_CONNECTOR_ADDR
// env (standalone runtime users). Config arg > env > auto-derive.
func TestConnectorAddrEnvFallbackWhenArgEmpty(t *testing.T) {
	t.Setenv("WORKER_CONNECTOR_ADDR", "192.168.1.50:50051")
	d, err := NewDockerRuntime("", "", 50051, "tok", "")
	if err != nil {
		t.Fatalf("NewDockerRuntime: %v", err)
	}
	if d.connectorAddr != "192.168.1.50:50051" {
		t.Fatalf("connectorAddr = %q, want env override %q", d.connectorAddr, "192.168.1.50:50051")
	}
}

// Networking must be explicit: an empty WORKER_CONNECTOR_ADDR (no autodetect
// opt-in) FAILS FAST with a message that names the variable and the opt-in —
// never a silent engine-dependent guess that may be unreachable from spawned
// containers (firewall, bridge, topology).
func TestNewDockerRuntimeRequiresConnectorAddr(t *testing.T) {
	t.Setenv("WORKER_CONNECTOR_ADDR", "")
	t.Setenv("WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT", "")
	_, err := NewDockerRuntime("", "", 50051, "tok", "")
	if err == nil {
		t.Fatal("expected error when WORKER_CONNECTOR_ADDR is empty and autodetect is not opted in")
	}
	if !strings.Contains(err.Error(), "WORKER_CONNECTOR_ADDR") {
		t.Fatalf("error must name WORKER_CONNECTOR_ADDR, got: %v", err)
	}
	if !strings.Contains(err.Error(), "WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT") {
		t.Fatalf("error must point at the WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT opt-in, got: %v", err)
	}
}

// An explicit override must win and never hit the fail-fast path — even when
// the autodetect opt-in is set (the opt-in only restores the legacy fallback
// for the empty case).
func TestNewDockerRuntimeOverrideUsedWithoutGuessing(t *testing.T) {
	t.Setenv("WORKER_CONNECTOR_ADDR", "")
	t.Setenv("WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT", "1")
	d, err := NewDockerRuntime("", "10.0.0.9:9999", 50051, "tok", "")
	if err != nil {
		t.Fatalf("NewDockerRuntime with explicit override: %v", err)
	}
	if d.connectorAddr != "10.0.0.9:9999" {
		t.Fatalf("connectorAddr = %q, want explicit override %q", d.connectorAddr, "10.0.0.9:9999")
	}
}

// A port-less override is completed with the connector listen port, so a
// worker on an OS-assigned port (WORKER_CONNECTOR_PORT=0) stays reachable.
func TestNewDockerRuntimePortlessOverrideGetsListenPort(t *testing.T) {
	t.Setenv("WORKER_CONNECTOR_ADDR", "")
	t.Setenv("WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT", "")
	d, err := NewDockerRuntime("", "host.docker.internal", 41234, "tok", "")
	if err != nil {
		t.Fatalf("NewDockerRuntime with port-less override: %v", err)
	}
	if d.connectorAddr != "host.docker.internal:41234" {
		t.Fatalf("connectorAddr = %q, want %q", d.connectorAddr, "host.docker.internal:41234")
	}
}

func TestWithListenPort(t *testing.T) {
	cases := []struct {
		name string
		addr string
		want string
	}{
		{"empty stays empty", "", ""},
		{"hostname gets port", "host.docker.internal", "host.docker.internal:41234"},
		{"IPv4 gets port", "192.168.1.50", "192.168.1.50:41234"},
		{"bare IPv6 gets bracketed", "fdc4:f303:9324::254", "[fdc4:f303:9324::254]:41234"},
		{"bracketed IPv6 gets port", "[fdc4:f303:9324::254]", "[fdc4:f303:9324::254]:41234"},
		{"explicit port kept verbatim", "host.docker.internal:26276", "host.docker.internal:26276"},
		{"explicit IPv6 port kept verbatim", "[fdc4::1]:50051", "[fdc4::1]:50051"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := withListenPort(tc.addr, 41234); got != tc.want {
				t.Fatalf("withListenPort(%q) = %q, want %q", tc.addr, got, tc.want)
			}
		})
	}
}

// The legacy auto-derive chain still works, but only under the explicit
// WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT=1 opt-in (which logs a warning).
func TestNewDockerRuntimeAutodetectOptInResolves(t *testing.T) {
	t.Setenv("WORKER_CONNECTOR_ADDR", "")
	t.Setenv("WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT", "1")
	d, err := NewDockerRuntime("", "", 50051, "tok", "")
	if err != nil {
		t.Fatalf("NewDockerRuntime with autodetect opt-in: %v", err)
	}
	if d.connectorAddr == "" {
		t.Fatal("autodetect opt-in must resolve a connector address")
	}
}

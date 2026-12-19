package runtime

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/docker/docker/api/types/network"

	"oasm-worker/internal/egress/upstream"
)

func envMap(env []string) map[string]string {
	m := map[string]string{}
	for _, e := range env {
		if k, v, ok := strings.Cut(e, "="); ok {
			m[k] = v
		}
	}
	return m
}

// Enabled egress injects proxy vars (upper + lower), socks5h ALL_PROXY with
// the per-execution token, loopback + worker-host NO_PROXY, and the on marker.
func TestBuildContainerEnvEgressEnabled(t *testing.T) {
	spec := JobSpec{JobID: "j-eg", Tool: "nuclei", TraceID: "t-eg", ConnectorToken: "exec-tok-1"}
	env := buildContainerEnv(spec, "worker-1:26276", "legacy", "exec-1", EgressConfig{Addr: "worker-1:26277", GrpcHost: "core-api", Enabled: true})
	m := envMap(env)
	wantProxy := "http://oasm:exec-tok-1@worker-1:26277"
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"} {
		if m[k] != wantProxy {
			t.Errorf("%s = %q, want %q", k, m[k], wantProxy)
		}
	}
	for _, k := range []string{"ALL_PROXY", "all_proxy"} {
		if m[k] != "socks5h://oasm:exec-tok-1@worker-1:26277" {
			t.Errorf("%s = %q", k, m[k])
		}
	}
	if m["WORKER_EGRESS_PROXY"] != "on" {
		t.Errorf("WORKER_EGRESS_PROXY = %q, want on", m["WORKER_EGRESS_PROXY"])
	}
	for _, want := range []string{"localhost", "127.0.0.1", "::1", "worker-1", "core-api"} {
		if !strings.Contains(m["NO_PROXY"]+","+m["no_proxy"], want) {
			t.Errorf("NO_PROXY must contain %q, got %q", want, m["NO_PROXY"])
		}
	}
	if strings.Contains(m["NO_PROXY"], "169.254.169.254") {
		t.Error("NO_PROXY must not bypass the metadata IP (deny, not bypass)")
	}
}

// Disabled egress emits no proxy vars but keeps the off marker.
func TestBuildContainerEnvEgressDisabled(t *testing.T) {
	spec := JobSpec{JobID: "j-eg2", Tool: "nuclei", ConnectorToken: "tok"}
	env := buildContainerEnv(spec, "worker-1:26276", "legacy", "exec-1", EgressConfig{})
	m := envMap(env)
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"} {
		if _, ok := m[k]; ok {
			t.Errorf("%s must be absent when egress disabled, got %q", k, m[k])
		}
	}
	if m["WORKER_EGRESS_PROXY"] != "off" {
		t.Errorf("WORKER_EGRESS_PROXY = %q, want off", m["WORKER_EGRESS_PROXY"])
	}
}

// withEgressPort swaps the connector port for the egress port on the same host.
func TestWithEgressPort(t *testing.T) {
	cases := []struct {
		in   string
		port int
		want string
	}{
		{"worker-1:26276", 26277, "worker-1:26277"},
		{"host.docker.internal:41234", 41235, "host.docker.internal:41235"},
		{"worker-1", 26277, "worker-1:26277"},
		{"", 26277, ""},
	}
	for _, tc := range cases {
		if got := WithEgressPort(tc.in, tc.port); got != tc.want {
			t.Errorf("WithEgressPort(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// With the proxy on only manifest egress: direct skips it; with it off or
// never configured every container goes direct.
func TestGoesDirect(t *testing.T) {
	proxied, direct := JobSpec{Image: "connector-nuclei"}, JobSpec{Image: "connector-nmap", DirectEgress: true}
	on := &DockerRuntime{}
	on.ConfigureEgress("10.0.0.2:26277", "core", true)
	if on.goesDirect(proxied) || !on.goesDirect(direct) {
		t.Fatal("proxy on: nuclei must be proxied, nmap direct")
	}
	off := &DockerRuntime{}
	off.ConfigureEgress("", "", false)
	if !off.goesDirect(proxied) {
		t.Fatal("kill switch: nuclei must go direct")
	}
	if !(&DockerRuntime{}).goesDirect(proxied) {
		t.Fatal("listener never configured: nuclei must go direct")
	}
}

// An upstream route lives in the egress proxy and only holds when the
// container cannot go around it: the proxy must be on for this spec and the
// connector network must be internal. Otherwise Create refuses before it
// touches the engine (no pull, no container).
func TestCreateUpstreamWithoutEgressRefused(t *testing.T) {
	routed := JobSpec{Image: "connector-nuclei", Tool: "nuclei", Upstream: []upstream.Proxy{{ID: "p1", Protocol: upstream.SOCKS5, Host: "198.51.100.7", Port: 1080}}}
	direct := routed
	direct.DirectEgress = true
	// What the Manager hands Create: the flag, never the proxies.
	flagged := JobSpec{Image: "connector-nuclei", Tool: "nuclei", UpstreamRouted: true}

	proxyOn := func(network string) *DockerRuntime {
		d := &DockerRuntime{connectorNetwork: network, connectorNetworkInternal: network != ""}
		d.ConfigureEgress("10.0.0.2:26277", "core", true)
		return d
	}
	notInternal := &DockerRuntime{connectorNetwork: "oasm-connectors"}
	notInternal.ConfigureEgress("10.0.0.2:26277", "core", true)
	proxyOff := &DockerRuntime{connectorNetwork: "oasm-connectors", connectorNetworkInternal: true}
	proxyOff.ConfigureEgress("", "", false)

	const refusal = "upstream route requires the egress proxy and an internal connector network"
	for name, tc := range map[string]struct {
		d    *DockerRuntime
		spec JobSpec
	}{
		"egress off":           {proxyOff, routed},
		"direct egress":        {proxyOn("oasm-connectors"), direct},
		"no connector netwk":   {proxyOn(""), routed},
		"flag, egress off":     {proxyOff, flagged},
		"flag, no network":     {proxyOn(""), flagged},
		"network not internal": {notInternal, routed},
		"flag, not internal":   {notInternal, flagged},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := tc.d.Create(context.Background(), tc.spec, RuntimeOpts{})
			if err == nil || err.Error() != refusal || !errors.Is(err, ErrUpstreamUnroutable) {
				t.Fatalf("Create error = %v, want ErrUpstreamUnroutable %q", err, refusal)
			}
		})
	}

	// Routable: Create gets past the check (and stops at the missing client).
	_, err := proxyOn("oasm-connectors").Create(context.Background(), routed, RuntimeOpts{})
	if err == nil || err.Error() == refusal {
		t.Fatalf("routable spec refused: %v", err)
	}
}

// PublicOnly is enforced by the egress proxy alone, so like an upstream route
// it needs a container that cannot go around it; otherwise Create refuses.
func TestCreatePublicOnlyWithoutEgressRefused(t *testing.T) {
	spec := JobSpec{Image: "obscura", Tool: "obscura", PublicOnly: true}
	direct := spec
	direct.DirectEgress = true

	proxyOn := func(network string) *DockerRuntime {
		d := &DockerRuntime{connectorNetwork: network, connectorNetworkInternal: network != ""}
		d.ConfigureEgress("10.0.0.2:26277", "core", true)
		return d
	}
	notInternal := &DockerRuntime{connectorNetwork: "oasm-connectors"}
	notInternal.ConfigureEgress("10.0.0.2:26277", "core", true)
	proxyOff := &DockerRuntime{connectorNetwork: "oasm-connectors", connectorNetworkInternal: true}
	proxyOff.ConfigureEgress("", "", false)

	for name, tc := range map[string]struct {
		d    *DockerRuntime
		spec JobSpec
	}{
		"egress off":           {proxyOff, spec},
		"direct egress":        {proxyOn("oasm-connectors"), direct},
		"no connector netwk":   {proxyOn(""), spec},
		"network not internal": {notInternal, spec},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := tc.d.Create(context.Background(), tc.spec, RuntimeOpts{})
			if !errors.Is(err, ErrPublicOnlyUnroutable) {
				t.Fatalf("Create error = %v, want ErrPublicOnlyUnroutable", err)
			}
		})
	}

	// Proxied on an internal network: past the check (stops at the missing client).
	if _, err := proxyOn("oasm-connectors").Create(context.Background(), spec, RuntimeOpts{}); err == nil || errors.Is(err, ErrPublicOnlyUnroutable) {
		t.Fatalf("routable public-only spec refused: %v", err)
	}
}

// The container env is built without the proxies: no host, user or password
// of an upstream proxy may reach the container.
func TestUpstreamCredsNeverInContainerEnv(t *testing.T) {
	spec := JobSpec{JobID: "j-up", Tool: "nuclei", ConnectorToken: "exec-tok", Upstream: []upstream.Proxy{
		{ID: "p1", Protocol: upstream.HTTP, Host: "proxy.example.net", Port: 3128, Username: "proxy-user", Password: "proxy-pass"},
	}}
	env := strings.Join(buildContainerEnv(spec, "worker-1:26276", "legacy", "exec-1", EgressConfig{Addr: "worker-1:26277", GrpcHost: "core", Enabled: true}), "\n")
	for _, secret := range []string{"proxy.example.net", "3128", "proxy-user", "proxy-pass", "cHJveHktdXNlcjpwcm94eS1wYXNz"} {
		if strings.Contains(env, secret) {
			t.Fatalf("container env carries %q", secret)
		}
	}
}

// CanRouteUpstream holds only when every connection of a proxied container
// must pass the egress proxy: listener up, dial address known, and an
// internal connector network.
func TestCanRouteUpstream(t *testing.T) {
	routable := func() *DockerRuntime {
		d := &DockerRuntime{connectorNetwork: "oasm-connectors", connectorNetworkInternal: true}
		d.ConfigureEgress("10.0.0.2:26277", "core", true)
		return d
	}
	if !routable().CanRouteUpstream() {
		t.Fatal("proxy on + internal network must be routable")
	}
	for name, mutate := range map[string]func(*DockerRuntime){
		"egress off":           func(d *DockerRuntime) { d.ConfigureEgress("", "", false) },
		"no egress addr":       func(d *DockerRuntime) { d.ConfigureEgress("", "core", true) },
		"no network":           func(d *DockerRuntime) { d.connectorNetwork = "" },
		"network not internal": func(d *DockerRuntime) { d.connectorNetworkInternal = false },
	} {
		d := routable()
		mutate(d)
		if d.CanRouteUpstream() {
			t.Fatalf("%s: must not be routable", name)
		}
	}
}

// The internal flag comes from the engine's view of the connector network;
// an inspect error or no network is never internal.
func TestNetworkInternal(t *testing.T) {
	stub := func(internal bool, err error) *stubInspector {
		return &stubInspector{networkInspect: func(_ context.Context, id string, _ network.InspectOptions) (network.Inspect, error) {
			if id != "oasm-connectors" {
				t.Fatalf("NetworkInspect(%q)", id)
			}
			return network.Inspect{Internal: internal}, err
		}}
	}
	if got, err := networkInternal(context.Background(), stub(true, nil), "oasm-connectors"); !got || err != nil {
		t.Fatalf("internal network: got %v, %v", got, err)
	}
	if got, err := networkInternal(context.Background(), stub(false, nil), "oasm-connectors"); got || err != nil {
		t.Fatalf("non-internal network: got %v, %v", got, err)
	}
	if got, err := networkInternal(context.Background(), stub(true, errors.New("boom")), "oasm-connectors"); got || err == nil {
		t.Fatalf("inspect error: got %v, %v", got, err)
	}
	if got, err := networkInternal(context.Background(), &stubInspector{}, ""); got || err != nil {
		t.Fatalf("no network: got %v, %v", got, err)
	}
}

// OASM_DNS_RESOLVERS is passed to connectors iff the worker has resolvers set.
func TestBuildContainerEnvDNSResolvers(t *testing.T) {
	spec := JobSpec{JobID: "j-dns", Tool: "subfinder", TraceID: "t-dns"}
	if _, ok := envMap(buildContainerEnv(spec, "worker-1:26276", "legacy", "exec-1", EgressConfig{}))["OASM_DNS_RESOLVERS"]; ok {
		t.Error("OASM_DNS_RESOLVERS must be absent when no resolvers are configured")
	}
	m := envMap(buildContainerEnv(spec, "worker-1:26276", "legacy", "exec-1", EgressConfig{DNSResolvers: "10.0.0.2:53,1.1.1.1:5353"}))
	if got := m["OASM_DNS_RESOLVERS"]; got != "10.0.0.2:53,1.1.1.1:5353" {
		t.Errorf("OASM_DNS_RESOLVERS = %q", got)
	}
}

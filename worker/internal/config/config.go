package config

import (
	"fmt"
	"strings"

	"github.com/joho/godotenv"
	"github.com/spf13/viper"
)

type TLSConfig struct {
	Enabled    bool   `mapstructure:"tls_enabled"`
	CAFile     string `mapstructure:"tls_ca_file"`
	CertFile   string `mapstructure:"tls_cert_file"`
	KeyFile    string `mapstructure:"tls_key_file"`
	ServerName string `mapstructure:"tls_server_name"`
}

type Config struct {
	ApiKey string `mapstructure:"api_key"`
	// MaxConcurrency is the max number of concurrent jobs. 0 (default) = auto:
	// ResolveMaxConcurrency sizes it from the CPU/RAM available to the worker.
	// A positive value is an explicit operator override.
	MaxConcurrency int    `mapstructure:"max_concurrency"`
	GrpcHost       string `mapstructure:"grpc_host"`
	GrpcPort       int    `mapstructure:"grpc_port"`
	ToolPath       string `mapstructure:"tool_path"`
	Network        string `mapstructure:"network"`
	// Name (WORKER_NAME) is the name the worker registers with; empty = the
	// OS hostname.
	Name          string    `mapstructure:"name"`
	WorkspaceRoot string    `mapstructure:"workspace_root"`
	TLS           TLSConfig `mapstructure:",squash"`

	// Connector server — Docker containers connect back to the worker via this gRPC endpoint.
	ConnectorPort                int    `mapstructure:"connector_port"`                  // gRPC port for connectors, default 26276
	ConnectorAddr                string `mapstructure:"connector_addr"`                  // REQUIRED dial address (host:port) connector containers use to reach the connector server; empty fails fast at runtime init unless autodetect is opted in below
	ConnectorAddrAllowAutodetect bool   `mapstructure:"connector_addr_allow_autodetect"` // WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT: restore the legacy auto-derive chain (self-IP → host.docker.internal → bridge gateway → 172.17.0.1) with a warning instead of failing fast
	ConnectorNetwork             string `mapstructure:"connector_network"`               // WORKER_CONNECTOR_NETWORK: Docker network connector containers join; a containerized worker attached to it is dialed on its own IP there (no published port, so the service can be scaled)
	ConnectorToken               string `mapstructure:"connector_token"`                 // shared secret for connector auth, empty = no auth
	Mode                         string `mapstructure:"mode"`                            // worker run mode: "cli", "node", or "" (unknown)

	// Egress proxy — connector containers route outbound traffic through a
	// worker-local listener instead of direct bridge egress.
	EgressPort  int    `mapstructure:"egress_port"`  // internal listener port, default 26277
	EgressProxy string `mapstructure:"egress_proxy"` // "on" (default) routes containers via the proxy; "off" is the kill switch restoring direct egress
	EgressAllow string `mapstructure:"egress_allow"` // comma-separated IPs/CIDRs the proxy may dial despite being non-public (on-prem Nessus/Acunetix)
	// EgressTLSIntercept is the operator veto for per-workspace HTTPS
	// interception of agent host commands; anything but empty or "on" disables.
	EgressTLSIntercept string `mapstructure:"egress_tls_intercept"`
	// UpstreamProxyAllow (WORKER_UPSTREAM_PROXY_ALLOW) lists the non-public
	// IPs/CIDRs a workspace upstream proxy may resolve to; empty = public only.
	UpstreamProxyAllow string `mapstructure:"upstream_proxy_allow"`

	// DNSResolvers (WORKER_DNS_RESOLVERS) sets the resolvers connector
	// containers' DNS forwarder uses (OASM_DNS_RESOLVERS): comma-separated
	// host:port or bare IP (port 53), reached through the egress proxy.
	// Empty (default) or "off" = the connector default (1.1.1.1, 8.8.8.8).
	DNSResolvers string `mapstructure:"dns_resolvers"`

	// Warm-pool container reuse (Phase 2).
	// PoolEnabled defaults to true; WORKER_POOL_ENABLED=false is the kill-switch
	// restoring the legacy 1-stream-1-container behavior (no acquire/reuse).
	PoolEnabled bool `mapstructure:"pool_enabled"`
	// ConnectorIdleTimeout is how long an idle pooled container may stay alive
	// before the sweeper stops+removes it. Seconds; default 60.
	// WORKER_CONNECTOR_IDLE_TIMEOUT exists for tuning/tests only — the code
	// constant ConnectorIdleTimeout in execution/timeouts.go is the default.
	ConnectorIdleTimeout int `mapstructure:"connector_idle_timeout"`
	// MaxReplicasPerImage caps how many busy containers may exist per image
	// (env WORKER_MAX_REPLICAS_PER_IMAGE always wins). Phase 3 replica policy:
	// when no idle container is available and the cap is reached, the job backs
	// off (job.go exhausted→retry) until an idle replica frees up — never a
	// hard Core failure. Default 1 = queue-behind-one: a burst on an empty pool
	// creates ONE container and reuses it serially; raise for per-image
	// parallelism at the cost of RAM and docker-daemon load.
	MaxReplicasPerImage int `mapstructure:"max_replicas_per_image"`
	// MaxJobsPerContainer caps sequential jobs a single pooled container may
	// run. Fixed at 1 in Phase 2 (a container is Busy while an execution is
	// in flight; reuse happens only when Idle).
	MaxJobsPerContainer int `mapstructure:"max_jobs_per_container"`

	// AgentSandbox runs agent shell commands (remote execute COMMAND) inside a
	// per-session locked-down container instead of `sh -c` on the worker host,
	// and advertises that to core-api (x-agent-sandbox metadata) so a shared
	// global worker may serve agents of every workspace. Fail closed: when the
	// Docker engine is unavailable commands error out, never fall back to host.
	AgentSandbox bool `mapstructure:"agent_sandbox"`
	// AgentSandboxImage is the sandbox image. Empty = auto: the worker's own
	// container image when containerized, else oasm/oasm-worker:latest.
	AgentSandboxImage string `mapstructure:"agent_sandbox_image"`
	// AgentSandboxToolsSource overrides what is mounted read-only at the tool
	// path inside the sandbox (volume name or absolute host path). Empty =
	// auto-detect from the worker's own tool-path mount.
	AgentSandboxToolsSource string `mapstructure:"agent_sandbox_tools_source"`

	// BrowserBackend (WORKER_BROWSER_BACKEND) runs agent browser sessions in
	// the worker's Chromium ("chromium", default) or one Obscura container per
	// session ("obscura"); read it through BrowserBackend.
	BrowserBackend string `mapstructure:"browser_backend"`
	// BrowserImage (WORKER_BROWSER_IMAGE, dev-only) overrides the Obscura
	// image core sends with "browser open".
	BrowserImage string `mapstructure:"browser_image"`
}

// WORKER_BROWSER_BACKEND values.
const (
	BrowserBackendChromium = "chromium"
	BrowserBackendObscura  = "obscura"
)

// BrowserBackend returns the normalised WORKER_BROWSER_BACKEND, empty meaning
// chromium. Any other value is an error: the worker refuses to start rather
// than guess which browser an operator meant.
func BrowserBackend(c Config) (string, error) {
	switch v := strings.ToLower(strings.TrimSpace(c.BrowserBackend)); v {
	case "", BrowserBackendChromium:
		return BrowserBackendChromium, nil
	case BrowserBackendObscura:
		return v, nil
	default:
		return "", fmt.Errorf("WORKER_BROWSER_BACKEND=%q: want %q or %q", c.BrowserBackend, BrowserBackendChromium, BrowserBackendObscura)
	}
}

// EgressEnabled reports whether connector containers should route egress
// through the worker-local proxy listener. Only the literal "off" (any
// case) disables — any other value, including "0", keeps the proxy on so a
// config typo fails closed to proxied egress.
func EgressEnabled(c Config) bool {
	return !strings.EqualFold(strings.TrimSpace(c.EgressProxy), "off")
}

// EgressTLSInterceptEnabled reports whether the worker may intercept HTTPS
// for workspaces that opted in. Unlike EgressEnabled this is a veto, so it
// fails towards off: only an empty value or "on" (any case) enables, and an
// operator writing "false" or "0" gets what they meant.
func EgressTLSInterceptEnabled(c Config) bool {
	v := strings.ToLower(strings.TrimSpace(c.EgressTLSIntercept))
	return v == "" || v == "on"
}

func LoadConfig() (*Config, error) {
	_ = godotenv.Load(".env")

	viper.SetEnvPrefix("WORKER")
	viper.SetEnvKeyReplacer(strings.NewReplacer("-", "_"))
	viper.AutomaticEnv()

	viper.SetDefault("api_key", "")
	viper.SetDefault("network", "")
	viper.SetDefault("name", "")
	viper.SetDefault("max_concurrency", 0) // 0 = auto-size from available CPU/RAM
	viper.SetDefault("grpc_host", "localhost")
	viper.SetDefault("grpc_port", 16276)
	viper.SetDefault("tls_enabled", false) // WORKER_TLS_ENABLED / --grpc-tls: TLS to core-api (required through Cloudflare on :443)
	viper.SetDefault("tool_path", DataPath("oasm-tools"))
	viper.SetDefault("workspace_root", DataPath("agent-sessions"))
	viper.SetDefault("connector_port", 26276)
	viper.SetDefault("connector_addr", "") // REQUIRED dial address for connector containers; empty fails fast unless connector_addr_allow_autodetect is set
	viper.SetDefault("connector_addr_allow_autodetect", false)
	viper.SetDefault("connector_network", "")
	viper.SetDefault("connector_token", "")
	viper.SetDefault("egress_port", 26277)
	viper.SetDefault("egress_proxy", "on")
	viper.SetDefault("egress_allow", "")
	viper.SetDefault("egress_tls_intercept", "on")
	viper.SetDefault("upstream_proxy_allow", "")
	viper.SetDefault("dns_resolvers", "")
	viper.SetDefault("mode", "")
	viper.SetDefault("pool_enabled", true)
	viper.SetDefault("connector_idle_timeout", 60)
	viper.SetDefault("max_replicas_per_image", 1)
	viper.SetDefault("max_jobs_per_container", 1)
	viper.SetDefault("agent_sandbox", false)
	viper.SetDefault("agent_sandbox_image", "")
	viper.SetDefault("agent_sandbox_tools_source", "")
	viper.SetDefault("browser_backend", BrowserBackendChromium)
	viper.SetDefault("browser_image", "")

	var cfg Config
	if err := viper.Unmarshal(&cfg); err != nil {
		return nil, err
	}

	// 0/unset means auto: resolve to a positive count here because the job
	// semaphore is sized directly from MaxConcurrency — a non-positive value
	// would build an unbuffered channel and stall every job. An explicit
	// positive value is the operator's override and passes through untouched.
	cfg.MaxConcurrency = ResolveMaxConcurrency(cfg.MaxConcurrency)

	return &cfg, nil
}

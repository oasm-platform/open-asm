# Workspace Upstream Proxies

A workspace can register HTTP, HTTPS or SOCKS5 proxies (`workspace-proxies` module in core-api). While at least one is enabled, the egress traffic of that workspace's connector scans leaves through those proxies instead of the worker's own IP. The rule is fail closed: a job that cannot be routed is failed or kept away from the worker. It never runs direct.

## Flow

1. **Claim.** core-api reads the workspace's enabled proxies when a job is claimed or dispatched, not when the job is created. A worker only gets the job if it advertised the capability on Join (`JoinRequest.upstream_proxy`), holds an encryption key, and is not a provider worker.
2. **Dispatch.** The proxies, with their credentials, are sealed to the worker's HPKE key inside `Job.sealed` (`upstream.proxies`). `Job.upstream_required` is sent in clear. A job that cannot be routed is failed with a reason that names the tool: built-in tools and `egress: direct` connectors.
3. **Worker job path** (`worker/internal/worker/job.go`). The job is upstream if `upstream_required` is set or the sealed bundle has proxies. It fails before any image pull or container start if the proxies are missing, the job is `egress: direct`, or the worker is not capable. The credentials are masked in logs, results and errors.
4. **Route.** `execution.Manager` registers the execution's route (proxies + workspace id) before the container exists, and drops it when the execution ends, including before a pooled container goes idle. The container env never carries the proxies. The route is only checked when a tunnel is dialled, so tunnels a connector keeps alive outlive the job that opened them. A warm container is therefore reused only by a job of the same workspace with the identical route: the same proxies (any order), with the same protocol, host, port and credentials, or direct for both. After a proxy is added, removed, edited or disabled, the next job gets a new container.
5. **Runtime.** `DockerRuntime.Create` refuses a routed container (`ErrUpstreamUnroutable`) unless `CanRouteUpstream()`: the egress proxy is on at a known dial address and the connector network is internal.
6. **Egress.** The worker egress proxy authenticates the container by its execution token and looks up its route (`egress.Options.Routes`). An execution with no route is denied. For a routed one, the target is vetted (egress policy, DNS) and the proxy is asked to `CONNECT` to the vetted **IP literal**, or a SOCKS5 IPv4/IPv6 address. Hostnames are never sent to the proxy. Plain HTTP also goes through a `CONNECT` tunnel. An HTTP/HTTPS proxy's custom headers (set per proxy in the workspace, up to 20, e.g. a commercial proxy's session or country header) are written on that `CONNECT` request, after `Proxy-Authorization`. They never reach the target: the worker does not read or rewrite what is tunnelled. SOCKS5 has no headers, so core-api refuses them on SOCKS5 proxies.

Proxy selection is round-robin per connection. The next proxy is tried only on a proxy-level error: TCP/TLS failure to the proxy, a policy refusal of its address, a timeout before it answered, HTTP 407, a malformed reply, a SOCKS auth failure, or SOCKS replies `0x01`/`0x07`/`0x08`. Each attempt has 5 s, within the 10 s dial budget. After 3 consecutive proxy-level failures, a proxy's breaker opens for 30 s (keyed by workspace id + proxy id). Each execution has at most 64 concurrent upstream dials. Errors carry only a kind and a proxy id, never a host, username or password.

## Proxy address policy

The worker resolves the proxy host itself and dials the vetted address, with no second lookup. An address passes if it is public or inside `WORKER_UPSTREAM_PROXY_ALLOW` (comma-separated IPs/CIDRs, empty by default). These are refused even when allowlisted:

- loopback, unspecified, multicast and link-local addresses (including `169.254.0.0/16`, `fe80::/10` and `fd00:ec2::254`);
- the worker's own interface addresses, plus the connector dial host and the gRPC host. These are resolved once at startup; a name that does not resolve is still refused by name. "Own interface addresses" means the interfaces the worker process sees: for a containerized worker those are the container's addresses, **not** the Docker host's LAN IPs or a NAT/public IP in front of it. If the interfaces cannot be listed, the worker does not advertise the capability;
- the cloud metadata host names and the egress deny hosts, matched by name.

An invalid `WORKER_UPSTREAM_PROXY_ALLOW` is logged and ignored, which leaves only public proxies. It never stops the worker.

> **Warning:** keep `WORKER_UPSTREAM_PROXY_ALLOW` to the ranges where your proxies actually live. It must not cover the Docker host or other infrastructure (databases, core-api, admin panels, the internal network around the worker): anyone with `proxy.write` in a workspace can point a "proxy" at any address inside the allowlist and have the worker open connections to it.

## Capability prerequisites

A worker advertises `upstream_proxy` only when all of these hold. It decides once at startup, before it joins and before the job poller starts, and the decision is fixed for the life of the process. To change it, fix the setup and restart the worker; the restart rejoins with the new value.

| Prerequisite | Setting |
|---|---|
| Node mode | `WORKER_MODE=node` (CLI mode runs only `screenshot`) |
| Egress proxy listening | `WORKER_EGRESS_PROXY` not `off`, and the listener started |
| Connector network | `WORKER_CONNECTOR_NETWORK` set |
| Internal network | `docker network inspect` reports `"Internal": true` for it (compose: `oasm-connectors` is `internal: true`). An inspect error counts as not internal |
| Encryption key | `<WORKER_TOKEN_FILE>.key` readable or creatable |

The startup log gives the result: `upstream proxies supported on this worker`, or `upstream proxies unsupported on this worker: <reason>`, where the reason is the first prerequisite that failed.

If the egress listener dies after startup, the capability stays advertised, but routed containers then have no route out: the connector network is internal and the proxy port refuses connections. Their jobs fail. They do not go direct.

## Not supported

- **`screenshot`**, the only built-in tool: it runs on the worker host, outside the egress proxy. Jobs are failed with the tool name. `subfinder`, `httpx` and `naabu` are connectors on the `oasm-connectors` network, so they are routed like any other connector.
- **`egress: direct` connectors** (`nmap`, `rustscan`): they bypass the egress proxy. Jobs are failed with the tool name.
- **Agent network tools**: `run_tool_connector`, `execute_remote_command` (host and sandboxed) and `retrieve_web_page` are refused while the workspace has an enabled proxy.
- **core-api's own egress**: LLM providers, external MCP servers and search providers are not routed through workspace proxies.

## Known limitations

- **Exit IP rotates per connection.** Round-robin runs per connection, so a scan using several proxies changes its exit IP between connections. Targets that tie sessions or cookies to the client IP may log the scanner out or rate-limit it.
- **Targets are addressed by IP.** The proxy gets `CONNECT 203.0.113.7:443`, not the hostname. Proxies that refuse `CONNECT` to an IP, or to ports other than 443, fail those connections. Squid's default `SSL_ports` ACL is one example.
- **DNS is never resolved by the proxy.** Names a tool hands to the egress proxy (HTTP `CONNECT` host, `socks5h`) are resolved by the worker, and the upstream proxy receives the IP. Lookups a connector makes itself (`subfinder`'s `dnsx`, `naabu`, `httpx`) go through its DNS forwarder: DNS-over-TCP queries to the `OASM_DNS_RESOLVERS` addresses (default 1.1.1.1 and 8.8.8.8, set with `WORKER_DNS_RESOLVERS`) leave through the upstream proxy as `CONNECT <resolver IP>:53`. Split-horizon names that only resolve behind the proxy do not work either way. The resolvers must be reachable on TCP/53 through the proxy, so a proxy that only allows 443 breaks DNS for those tools.
- **Plain `http` and `socks5` proxies send their credentials and the tunnelled traffic in clear** between the worker and the proxy. Use `https` proxies on untrusted networks; they verify the proxy certificate against the system roots (TLS ≥ 1.2, no skip-verify option).
- **HTTPS proxies:** a half-close through the tunnel is sent as a TLS `close_notify`, so a peer that expects a TCP half-close may see the whole connection end.
- **Some proxy failures count as target errors** and trigger no failover or breaker: an ACL `403` (or any non-2xx `CONNECT` reply other than 407), a proxy that accepts the `CONNECT` and then hangs, and TLS alerts after the proxy handshake.
- **Masking:** proxy usernames, passwords and header values of 4 or more characters are replaced with `***` in container logs, results and errors. This also hits the same strings when they appear in scan output for another reason. Shorter values are not masked.

## Bulk import

Settings → Proxies → **Import** takes a CSV or JSON file of up to 50 proxies (1 MB). The console parses the file and sends the entries to `POST /workspace-proxies/import`, which creates each one on its own with the same checks as a single create, always disabled. Invalid entries are skipped and listed with their row; the valid ones are still created.

- **CSV**: a header row with any of `name`, `protocol`, `host`, `port`, `username`, `password` (case-insensitive); an empty cell means "not set". Any other column, such as `headers`, refuses the whole file.
- **JSON**: an array of objects shaped like the create body, including `headers` (`[{ "name": "X-Session", "value": "..." }]`).

```csv
name,protocol,host,port,username,password
Office,http,proxy.example.com,8080,alice,s3cret
Backup,socks5,socks.example.com,1080,,
```

## Upgrading

subfinder, httpx and naabu are preinstalled connectors now (they were built-in CLIs run on the worker host). When you move an existing install:

- **Upgrade core and workers together.** An older node-mode worker does not send the structured result that `subfinder` and `httpx` jobs need; core fails such a job with "<tool> result arrived without structured data; upgrade the worker" instead of recording an empty scan.
- **The images must be pullable.** Each worker pulls `ghcr.io/oasm-platform/connector-subfinder`, `connector-httpx` and `connector-naabu` from ghcr. On an air-gapped install, mirror them to your registry or preload them on every worker.
- **DNS default changed.** Connector DNS used to come from the host `resolv.conf`. It now goes to 1.1.1.1 and 8.8.8.8 over TCP/53 through the egress proxy. Where public DNS is blocked, or names are split-horizon, set `WORKER_DNS_RESOLVERS`. A private resolver IP must also be in `WORKER_EGRESS_ALLOW`.
- **Internal targets need `WORKER_EGRESS_ALLOW`.** naabu and httpx obey the egress policy now, so an RFC1918 target that is not allowed shows its ports as closed. Add the ranges you scan.
- **Cleanup.** The `worker-tools-cache` volume no longer receives tool binaries and can be removed once the stack is down.

## Configuration

```
WORKER_MODE=node
WORKER_EGRESS_PROXY=on
WORKER_CONNECTOR_NETWORK=oasm-connectors   # must be an internal Docker network
WORKER_UPSTREAM_PROXY_ALLOW=10.20.0.0/16   # optional: private proxies
```

Code: `worker/internal/worker/capability.go` (capability, route adapter, address policy), `worker/internal/egress/route.go` and `worker/internal/egress/upstream/` (dialing), `worker/internal/execution/routes.go` (route table), `worker/internal/runtime/docker.go` (`CanRouteUpstream`).

# ADR 0001: Connector DNS resolution

- Status: Accepted
- Date: 2026-12-19
- Issue: #984 (related: #832, #974)
- Updated 2026-12-20: the Obscura connector moved from `screenshot/obscura/` to
  `obscura/` in oasm-connectors; it still forces `socks5h`, in job mode
  (`obscura/adapter.go`) and in agent browser session mode. Paths below are as
  of the decision.

## Context

Connector containers run on the `oasm-connectors` Docker network, which is
`internal: true`. They reach the internet only through the worker egress proxy
(`worker/internal/egress`, port 26277), using `HTTP(S)_PROXY=http://…` and
`ALL_PROXY=socks5h://…` set by `buildContainerEnv`
(`worker/internal/runtime/docker.go`). Docker's embedded DNS on that network
cannot resolve external names, and the egress proxy only offers TCP tunnels
(HTTP `CONNECT`, SOCKS5 `CONNECT`), so plain UDP/53 lookups fail.

Names reach a resolver in one of three ways today:

1. **At the egress proxy.** A tool that hands a hostname to the proxy (HTTP
   `CONNECT host:port`, or SOCKS5 with `socks5h`) never resolves it itself. The
   worker resolves it, applies the egress policy to the resulting IP, and for a
   routed job asks the workspace upstream proxy to `CONNECT` to the IP literal
   (`docs/worker/upstream-proxies.md`). dirsearch uses `ALL_PROXY` this way
   (`url_discovery/dirsearch/dirsearch.go` in oasm-connectors), and the new
   Obscura screenshot connector forces `socks5h` (`screenshot/obscura/adapter.go`).
2. **Per-connector forwarder.** Tools that do their own DNS (subfinder's dnsx,
   httpx, naabu) call `dnsforward.Start` from oasm-connectors
   `sdk/dnsforward`. It listens on `127.0.0.1:5353` (UDP and TCP) and forwards
   each query as DNS-over-TCP to `OASM_DNS_RESOLVERS` (default `1.1.1.1:53`,
   `8.8.8.8:53`) through `ALL_PROXY`. The oasm-connectors change for
   [oasm-connectors#56](https://github.com/oasm-platform/oasm-connectors/issues/56)
   replaced one tunnel per query with 4 persistent, pipelined conns per resolver
   (`sdk/dnsforward/pool.go`) and caps in-flight queries at 256.
3. **Nothing.** Any other connector that resolves names itself (for example a
   Python tool that ignores proxies for DNS) gets Docker's embedded DNS and fails.

The worker side of the forwarder is only configuration:
`worker/internal/dnsresolver` parses `WORKER_DNS_RESOLVERS` (IP or IP:port
only, a bare IP gets `:53`, `off` or empty keeps the connector default),
`worker/internal/worker/client.go` refuses to start on an invalid value, and
the runtime passes the result to containers as `OASM_DNS_RESOLVERS`. The worker
runs no resolver.

Problems raised in #984:

- Only Go connectors that call `dnsforward.Start` get DNS for their own lookups.
- One forwarder per container; the default resolvers live in the SDK while the
  override is a worker setting, so there are two sources of truth.
- Forwarded queries leave through workspace upstream proxies as
  `CONNECT <resolver>:53`. A proxy that only allows 443 breaks DNS for these
  tools. Split-horizon names behind the proxy do not resolve either way.
- DNS is not logged or governed in one place.

## Decision

1. Keep the per-connector `sdk/dnsforward` forwarder for the connectors that
   need raw DNS (subfinder/dnsx, httpx, naabu). With oasm-connectors#56's
   pooling its cost per query is low enough that it is no longer the bottleneck
   that motivated the issue.
2. Prefer `socks5h` (resolution at the egress proxy) for every connector whose
   tool supports SOCKS. New connectors should hand hostnames to the proxy rather
   than resolve them. This needs no forwarder, keeps resolution under the
   egress policy, and never sends DNS through an upstream proxy.
3. Revisit a worker-side resolver when a connector that cannot use the Go SDK
   (Python, Node, etc.) needs DNS for names that `socks5h` does not cover, i.e.
   it must resolve names itself rather than connect to them.

## Consequences

- No change to the worker. The pooled forwarder only reaches users once the
  subfinder, httpx and naabu connector images are rebuilt against an SDK that
  includes oasm-connectors#56 and the manifest points at those builds; images
  built before it still open one tunnel per query.
- The two sources of truth for resolver defaults remain: the SDK default and
  `WORKER_DNS_RESOLVERS`. Changing the default means changing the SDK.
- The 443-only upstream proxy limitation remains for forwarder users and stays
  documented in `docs/worker/upstream-proxies.md`.
- Connector authors must know which mode their tool uses. A tool that resolves
  names itself and cannot call `dnsforward.Start` will fail on the internal
  network; that is the trigger for revisiting this decision.

## Alternatives considered

**Worker-run resolver on the connector network.** The worker would serve DNS
on its `oasm-connectors` address and set it as each container's DNS server
(Docker `HostConfig.DNS`). It would forward to the configured resolvers,
directly or through the job's upstream route.

- Pros: works for any connector language; one place for resolver policy and
  logging; one source of truth for resolvers; `sdk/dnsforward` could be removed.
- Cons: the worker must map a query to its execution (by source IP on the
  connector network) to pick the right upstream route and tenant, which the
  token-based egress auth does not give for free; a new UDP/TCP listener and
  failure mode in the worker that every container depends on; warm-pool
  containers keep their DNS setting, so route changes need the same care as
  `routeFingerprint`; it does not fix the 443-only proxy case unless queries
  move to DNS-over-HTTPS. Not worth it while the only raw-DNS users are Go
  connectors already on the SDK.

**Resolve everything at the egress proxy (`socks5h` only).** Simplest and
already the preferred path, but tools such as dnsx and naabu need DNS answers
themselves (enumeration, record types other than A/AAAA), which a SOCKS
`CONNECT` cannot provide. Hence the forwarder stays for them.

**DNS-over-HTTPS in the forwarder.** Would pass 443-only upstream proxies.
Deferred: it changes the resolver contract (`host:port` IPs today) and can be
added inside `sdk/dnsforward` later without affecting this decision.

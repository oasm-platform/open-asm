# Upgrading

Notes for operators moving an existing install to a new release. Read the section for every release you skip over.

## Discovery scans the top 1000 ports

Domain, IP and CIDR discovery now scans naabu's 1000 most common ports (was 100), so a port scan takes longer. The stored default workflows are updated when the new core starts. Project workflows created from them earlier are not: edit their naabu step to change its ports. Older copies with gau, gitleaks, trivy or nuclei also keep the config they copied, and it still wins over the profile. Project workflows created from now on start with the new defaults, and the workspace's profile wins over those too.

In the default workflows, a workspace's default tool profile now wins over the workflow's own config. Before, the workflow won. This also applies to gau, gitleaks, trivy and nuclei, so check the default profiles of these tools. A default naabu profile with `topPorts: "100"` keeps discovery at 100 ports, and one with `ports` scans only those. To scan the top 1000, set `topPorts` to `"1000"` and clear `ports` in it. If you delete the profile instead, the oldest remaining naabu profile becomes the default, so check that one too.

## Agent shell commands run in a sandbox by default

A node-mode worker that reaches a Docker engine now runs agent shell commands in a container per session, as `WORKER_AGENT_SANDBOX=true` did. Before, a worker without that setting ran them on its host, as the worker's own user. The shipped `docker-compose.yml` already set it, so nothing changes there. CLI-mode workers and workers without Docker keep running commands on the host and log a warning at start.

**What changes on a worker that had no `WORKER_AGENT_SANDBOX`**

- Commands no longer see the host's files, programs and `localhost`. They have the tools of the sandbox image (`WORKER_AGENT_SANDBOX_IMAGE`, default the worker's own image, or `oasm/oasm-worker:latest` for a host binary), 1 CPU and 1 GiB of memory.
- They run on the engine's default `bridge` network, not on the worker's: names of other containers and of a compose network do not resolve there, and `localhost` is the sandbox itself.
- Their HTTP requests are not in the agent's HTTP request log, and the "Decrypt HTTPS from agent commands" setting has no effect: both cover host commands only.
- A global worker starts to serve the agents of every workspace, which core allows only for sandboxed workers.
- A host binary pulls the sandbox image at its first start. Until it is there, commands answer `the agent sandbox image is downloading, retry in a minute`.
- If the engine's socket is there but does not work (the engine is stopped, or the worker's user may not use it), commands fail; they never move to the host on their own. A missing socket, or on Windows a missing named pipe, counts as no Docker: some engines, Docker Desktop among them, remove it when they stop. The worker looks for the engine only at its start, so restart it after you install or start Docker. Only `WORKER_AGENT_SANDBOX=true` guarantees the sandbox.

**Choose yourself**

- `WORKER_AGENT_SANDBOX=false` keeps commands on the host. Read the note on agent commands in [SECURITY.md](../SECURITY.md) first.
- `WORKER_AGENT_SANDBOX=true` never uses the host, also when Docker is down at start.
- Any other value stops the worker at start.

## New nuclei, naabu, subfinder and dnsx images

These connectors have new image tags. On an air-gapped install, mirror them before you start the new core, or their jobs fail when a worker pulls the image: `connector-nuclei:3.11.1-1`, `connector-naabu:2.8.0-1`, `connector-subfinder:2.17.0-2` and `connector-dnsx:1.2.3-2`. nuclei is not preinstalled, so a worker pulls it with its first job, not after joining.

A nuclei scan may now take an hour (was 10 minutes). Upgrade the workers together with core: an older worker fails a nuclei job that waits more than 10 minutes behind another one.

## Audit log is kept in the database for two years

Audit rows stay in Postgres for two years (was 90 days) and are no longer archived to files. `AUDIT_ARCHIVE_DIR` is not read any more. There is no migration.

**After you upgrade**, delete or secure the old archive directory (`audit-archive` by default) if you have one: it holds names, emails and IP addresses, and nothing expires it. Rows the old job already deleted do not come back.

## Known host import adds the dnsx connector

Known hostnames can be imported into an existing DOMAIN target and resolved
with the new preinstalled `dnsx` connector (image
`ghcr.io/oasm-platform/connector-dnsx`, manifest version `1.2.3-2`). This is a
preinstalled connector like subfinder/httpx/naabu/screenshot; no database
migration is needed.

- **Make the image pullable.** On an air-gapped install, mirror
  `ghcr.io/oasm-platform/connector-dnsx` along with the other preinstalled
  connector images, keeping names and tags, and set `CONNECTOR_IMAGE_REGISTRY`
  as described below. A node-mode worker pulls it after joining.
- **Resolve jobs need a node-mode worker with Docker**, like every connector.
  Imported hosts join project scope rules through `asset.discovered`; the
  resolve-only `known_host_resolution` workflow runs only the accepted hosts.
  A repeat import skips hosts whose resolve job is already pending/in progress.
- **Stop every older core replica before starting the new core, and snapshot
  the database before a rollback.** An older core's connector manifest does not
  list `dnsx`; its tool sync deletes the `dnsx` tool row, its workspace links,
  `dnsx` jobs (including pending resolve jobs) and `dnsx` config profiles.
  Imported assets and `known_ip` observations remain. Restore the snapshot if
  you roll back.
- **Re-scan compatibility:** imported assets are ordinary non-primary host
  assets. The known `host,ip` pair is stored as a `known_ip` observation and is
  kept when later DNS refreshes replace the DNS-sourced rows.

## The geo-ip service is gone

core-api reads the DB-IP Lite databases itself now. The API image contains them, so the `geo-ip` container (`oasm/dbip`) has no use any more. There is no migration, and stored locations stay.

**Upgrade**

- **Change the image and the compose file together.** Remove the `geo-ip` service (`geo-ip-database` in some compose files), its volume and every `depends_on` that names it. `GEO_IP_URL` and `GEO_IP_TIMEOUT_MS` are not read any more; remove them once every replica runs the new release, because an older one does not start without `GEO_IP_URL`.
- **Remove the old container** once every replica runs the new release: `docker compose up -d --remove-orphans`, or `docker rm -f geo-ip`.
- **Expect a larger API image**: about 135 MB more unpacked. The databases are memory-mapped, so replicas on one host share that memory.

**After you upgrade**

- The data is as new as the image: DB-IP publishes once a month, and a new image brings the new month. Admin → About shows the month in use. If you build the image yourself, pass `--build-arg GEOIP_DB_MONTH=YYYY-MM`: without it Docker reuses the cached databases of an earlier build.
- To use your own copy, mount a directory with `dbip-city-lite.mmdb` and `dbip-asn-lite.mmdb` and set `GEOIP_DB_DIR` to it. Never change a file in place while the API runs, which can crash it: replace it whole, then restart.
- Without readable databases the API still starts and logs one warning; new IPs get no location until the files are there.

**Roll back**

Restore the previous image together with the previous compose file, `geo-ip` service and `GEO_IP_URL` included.

## screenshot becomes a connector

`screenshot` is a preinstalled connector now, like subfinder, httpx and naabu. It renders pages in the Obscura headless browser inside a container (image `ghcr.io/oasm-platform/connector-obscura`) instead of the worker's own Chromium. No tool is built in any more. The AI agent's browser moves to the same image: the worker image no longer contains Chromium, and each agent browser runs as its own Obscura container. Details: [Screenshot connector](worker/screenshot.md), [Agent Browser](worker/browser.md).

**Before you upgrade**

- **Make the image pullable.** Mirror `ghcr.io/oasm-platform/connector-obscura` along with `connector-subfinder`, `connector-httpx` and `connector-naabu` on an air-gapped install, keeping names and tags, and set `CONNECTOR_IMAGE_REGISTRY` as described in the next section. The agent browser uses the same image.
- **Snapshot the database.** A migration makes `workspace_tools` unique per tool and workspace and deletes duplicate rows first. Rolling it back restores the old index, not the deleted rows. Rolling core back to an earlier release after this upgrade, or an older core replica booting after it, also deletes the `screenshot` tool row and, by cascade, its job history and config profiles. Take a database snapshot first and restore it if you roll back.

**Upgrade**

- **Stop every older core replica first.** Start the new release only once no replica of the previous one runs (a `Recreate` strategy, or scale the old deployment to 0). An older replica that consumes the shared job result queue marks screenshot connector jobs completed with no image. It also creates workspaces without the preinstalled connectors; the new release installs them within 10 minutes.
- **Upgrade workers with core.** A current worker accepts connector results up to 16 MiB and forwards one screenshot per job. The screenshot connector sends its image as a finding, which a worker from the previous release drops, so core dispatches screenshot jobs only to workers that advertise on Join that they read finding data. Until a worker is upgraded its workspace's screenshot jobs stay pending; with only older node-mode workers registered, new screenshot steps fail at once with "No connected node-mode worker in this workspace can run screenshot connectors. Upgrade the worker." If a job still reaches an old worker, core fails it with "screenshot result arrived without image data; upgrade the worker" instead of recording an empty screenshot.
- **Upgrade workers with core for the agent browser too.** The agent's `browser_*` tools run only on workers that advertise `obscura_browser` on Join. In a conversation pinned to an older worker every browser tool fails with "this worker does not support the browser; upgrade the worker". A worker from this release still refuses a `browser ...` shell line an older core sends.
- **No rolling core deploy for this release.** Do not run core instances of the old and the new version side by side: stop every old core instance before you start a new one. Mixed, the two versions write different stream holder marks for a worker (the new one adds a stream id and time, the old one a plain token), so the instances can keep closing each other's worker streams, and a browser action forwarded between them can run twice.
- **Rolling a worker back to a build without the agent browser:** do it only once every core instance runs this release. The new core resets `workers.obscuraBrowser` when the older worker rejoins; an older core's rejoin does not touch it, so the flag stays `true` and core keeps sending browser calls to that worker, which ignores them: each browser tool then fails after 60 s with "the browser call timed out; the page state is unknown — take a snapshot before retrying" instead of "this worker does not support the browser; upgrade the worker".
- **Run a node-mode worker with Docker.** A CLI-mode worker (the console's one-line install) runs no scan tool now, not even `screenshot`, and no agent browser. Screenshot jobs need a worker started with `--mode node` and access to the Docker socket, like the other connectors; the agent browser also needs the egress proxy and an internal `WORKER_CONNECTOR_NETWORK` (see [Agent Browser](worker/browser.md#requirements)).
- **Allow internal targets.** Every request of the page goes through the worker egress proxy, so screenshots of RFC1918 targets are denied unless the ranges are in `WORKER_EGRESS_ALLOW`. A denied target is retried and then fails; it does not give an empty screenshot.
- **Upstream proxies apply.** In a workspace with enabled upstream proxies, screenshots load through them. Before, a screenshot job in such a workspace was failed because built-in tools cannot be routed.

**After you upgrade**

- Tool sync converts the `screenshot` row in place on the first boot of core. It keeps its id, so workflows, pipelines and stored screenshots stay. Pending screenshot jobs are given the web URL as their connector input; a job whose service never had a successful HTTP probe gets `http://<host>` on port 80, `https://<host>` on 443 and `https://<host>:<port>` otherwise.
- **Agent browser.** The worker no longer contains Chromium, go-rod or the `browser ...` command; the agent drives Obscura's own MCP tools instead. `WORKER_BROWSER_BACKEND` and `WORKER_BROWSER_IMAGE` are not read; remove them from `worker/.env` and the compose file if you set them. Private targets of the agent browser follow `WORKER_EGRESS_ALLOW` (public addresses only on a sandboxed worker), and the browser is refused in a workspace with enabled upstream proxies. See [Agent Browser](worker/browser.md).

## subfinder, httpx and naabu become connectors

`subfinder` (with `dnsx`), `httpx` and `naabu` are preinstalled connectors now: every workspace has them, and a worker runs them as containers. They used to be built-in CLIs that the worker downloaded and ran on its host. (`screenshot` was the only built-in tool left after this release; a later release made it a connector too.)

**Before you upgrade**

- **Snapshot the database.** Rolling core back to an earlier release after this upgrade deletes the `subfinder`, `httpx` and `naabu` tool rows and, by cascade, their job history. Take a database snapshot first and restore it if you roll back.
- **Make the images pullable.** Each worker pulls `ghcr.io/oasm-platform/connector-subfinder`, `connector-httpx` and `connector-naabu` from ghcr. On an air-gapped install, mirror them to your own registry, keeping their names and tags, and set `CONNECTOR_IMAGE_REGISTRY` on core-api to it (e.g. `registry.example.com/oasm`): core then sends workers that registry instead of `ghcr.io/oasm-platform`. Or preload the images on every worker before you upgrade.

**Pulls after an upgrade**

A node-mode worker pulls the images of the preinstalled connectors (subfinder, httpx, naabu and screenshot) in the background once it has joined core, two at a time, so the first discovery job does not wait for them. A failed pull is logged as a warning and retried the next time the worker joins. A job that starts before the pull ends pulls the image itself. Either way the pull is not counted against the connector connect timeout (5 minutes): that timer starts once the container exists. A slow first pull only delays the job. An agent `run_tool_connector` call is the exception: core waits a fixed time for it, and a cold pull of a connector that is not preinstalled uses up part of that wait.

**Upgrade**

- **Upgrade core and workers together.** core dispatches `subdomains` and `http_probe` connector jobs only to workers that advertise structured connector data on Join, so an older worker gets none of them. If a job still reaches an old worker, core fails it with "<tool> result arrived without structured data; upgrade the worker" instead of recording an empty scan.
- **Run at least one node-mode worker with Docker.** Connectors, these three included, need a worker started with `--mode node` (`WORKER_MODE=node`) and access to the Docker socket. A CLI-mode worker (the console's one-line install) ran only `screenshot` in this release. When a workspace has no connected node-mode worker, connector jobs fail immediately with: "No node-mode worker is connected to this workspace. Connectors, including subfinder, httpx, naabu and screenshot, need a worker started with --mode node and access to Docker." (The message named only subfinder, httpx and naabu in this release.)
- **Allow internal targets.** naabu and httpx obey the worker egress policy now, so an RFC1918 target that is not allowed shows its ports as closed. Add the ranges you scan to `WORKER_EGRESS_ALLOW`.
- **Check DNS.** Connector DNS used to come from the host `resolv.conf`. It now goes to 1.1.1.1 and 8.8.8.8 over TCP/53 through the egress proxy. Where public DNS is blocked or names are split-horizon, set `WORKER_DNS_RESOLVERS`; a private resolver IP must also be in `WORKER_EGRESS_ALLOW`. With workspace upstream proxies, see [DNS through upstream proxies](worker/upstream-proxies.md#known-limitations).

**After you upgrade**

- **Remove the `worker-tools-cache` volume.** It no longer receives tool binaries, but the old `subfinder`, `httpx` and `naabu` stay in it. The worker puts `WORKER_TOOL_PATH` on the `PATH` of the agent's host commands, so the agent can still find and run those stale, unmaintained binaries until they are gone. With the stack down, run `docker volume rm <project>_worker-tools-cache`; compose recreates it empty. On a binary install, delete the old binaries from `WORKER_TOOL_PATH` (default `oasm-tools`).

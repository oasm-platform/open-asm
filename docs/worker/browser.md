# Agent Browser

The AI agent's browser is Obscura (0.2.9), run from the same connector image as scan screenshots: `ghcr.io/oasm-platform/connector-obscura:0.2.9` (manifest slug `screenshot`, name "Obscura browser", source `obscura/` in `oasm-connectors`). The worker hosts no browser of its own. For each agent browser it starts one container of that image in session mode (`OASM_OBSCURA_MODE=session`), where `obscura mcp --http` serves Obscura's own MCP tools on port 3000, and forwards the agent's tool calls to it.

Scan screenshots use the same image in job mode: [screenshot.md](screenshot.md).

## Requirements

A worker offers the browser only when it can confine a session container to the egress proxy:

- node mode (`WORKER_MODE=node`) with access to Docker;
- the egress proxy on (`WORKER_EGRESS_PROXY`, default on);
- an internal `WORKER_CONNECTOR_NETWORK` (compose's `oasm-connectors` is `internal: true`).

At startup the worker logs `agent browser sessions run in Obscura containers`, or `agent browser unavailable on this worker: <reason>`. Only a capable worker advertises `obscura_browser` on Join. A conversation not yet pinned to a worker gets a capable one when one is online. Core sends browser calls to the conversation's worker only when it advertised it; otherwise (for example the conversation is pinned to an older worker) the agent gets `this worker does not support the browser; upgrade the worker`. That text also covers a current worker that is not capable (CLI mode, no Docker, egress proxy off, connector network not internal): fix its setup and restart it.

The image is pulled like the other preinstalled connector images (in the background after Join; mirror it and set `CONNECTOR_IMAGE_REGISTRY` on an air-gapped install). If it is not on the worker yet when a session starts, the worker starts a pull and the call fails with `browser image is downloading, retry in a minute`.

## Tools

The agent gets one `browser_*` tool per Obscura MCP tool: the names, descriptions and argument schemas are Obscura's own, read from the connector manifest (`agentBrowser.tools`). 36 tools are exposed; `browser_screenshot` and `browser_pdf` are not, because page images never go to the model.

- Agent mode only, in a conversation, for a member with `worker.write`. If that membership check cannot be read while a turn's tools are built, the turn goes on without the browser tools. The main agent always has them; a subagent has them when its definition lists the skill `browser` or the token `browser` in `tools:` (built-ins: `auto`, `pentest`, `webapp-tester`).
- **Read-only tools run without approval:** `browser_snapshot`, `browser_markdown`, `browser_links`, `browser_interactive_elements`, `browser_detect_forms`, `browser_get_attribute`, `browser_count`, `browser_search`, `browser_extract`, `browser_tab_list`, `browser_network_requests`, `browser_console_messages`, `browser_get_cookies`, `browser_storage_state`, `browser_wait_for`, `browser_wait_for_text` (the manifest's `agentBrowser.readOnly`; Obscura sets no MCP annotations, so this list is ours).
- **Every other tool is an action** and goes through the approval flow like a shell command: asked in Manual mode, passed in Auto mode; a subagent cannot wait for a prompt, so a call that would need one is refused there. This includes `browser_navigate`, `browser_click`, `browser_fill`, `browser_evaluate`, `browser_wait_for_function`, `browser_set_cookie`, `browser_set_storage_state` and `browser_close`. A run without approvals (a custom subagent outside Auto mode) gets only the read-only tools.
- **Scope check.** The `url` of `browser_navigate` and `browser_tab_new` is checked against the conversation's scope: an excluded host is refused, a host outside the scope asks for approval (a subagent is refused). The host is read with the WHATWG URL parser the browser uses (`https:evil.com`, `%65vil.com`, `\` as `/`, IDN compared as punycode), and a URL with no http(s) host (`javascript:`, `file:`, `about:blank`, no scheme, unparsable) counts as outside the scope. Where the page goes afterwards (redirects, clicks, form submits, `browser_evaluate`) is not checked; the egress policy below is the boundary.
- **Upstream proxies.** In a workspace with an enabled upstream proxy every browser tool is refused, read-only ones included, like the agent's other network tools.

The model reads only the text Obscura returns, at most 64 KiB per call. A longer reply is cut there and ends with a `[truncated: ...]` note that tells the model how to ask for less (`max_chars` on `browser_snapshot` / `browser_markdown`, `limit` on `browser_links` / `browser_interactive_elements` / `browser_search`, a narrower selector or expression). When Redis is up the full text is kept for 1 hour and the note gives its `runId` for `read_tool_output`.

An action runs once per tool call id: a retried call with the same id and arguments gets the stored result instead of clicking or submitting again. If Redis is down the action still runs (no duplicate check). A call that never reached a worker (no worker available, or the worker does not support the browser) is not stored, so its retry runs. The `browser` skill tells it how to work with refs: navigate, snapshot, act on a ref, snapshot again after the page changes.

## Sessions

Each agent has its own browser: the main agent of a conversation has one, and each subagent run has another. Core sends an opaque session key (`b-` + sha256 of the conversation id and the subagent run id or `main`); the worker starts a container for a key on its first call and keeps it for the following ones. One container is one browser, and calls to it run one at a time.

A session ends when:

- the agent calls `browser_close` (Obscura answers, then the container is removed);
- it has been idle for 10 minutes;
- the subagent run that owns it ends (its browser is closed at the end of the run);
- the conversation is deleted, or the project it belongs to (the main agent's browser);
- the worker shuts down; containers left by a killed worker are removed by the startup orphan reconcile.

A worker runs at most 8 sessions. A shared global worker also runs at most 4 of one workspace (core sends the workspace with each call, and tells the worker whether it is that workspace's own worker; calls from an older core carry no workspace and share one bucket of 4), so one workspace cannot take every browser of a shared worker. On a workspace's own worker that workspace may use all 8. A new session over either limit is refused; another conversation's browser is never closed to make room, and a live session keeps answering at the limit. Each session container gets 1 CPU and 1 GiB of memory and runs outside the connector job budget.

A session belongs to the workspace that opened it: a call naming its session key from another workspace is refused with the generic `the browser call failed on the worker`, and a close from another workspace is ignored (core sends the workspace with every call and close). A session opened by an older core carries no workspace; after the upgrade the first call or close that names a workspace takes it over, and from then on it is bound to that workspace like any other (calls without a workspace are refused, closes without one ignored).

## Network

The container sits on the internal connector network with no route out except the worker egress proxy. The adapter in the container holds the egress credential and gives Obscura a credential-free SOCKS relay, so neither Obscura nor page JavaScript can read it. The MCP endpoint needs a per-session bearer token (32 random bytes) that only the worker knows.

- Every request of the page (document, subresources, `fetch`/XHR, iframes, redirects) goes through the egress proxy and its policy. Page WebSockets open no connection in Obscura 0.2.9.
- With `WORKER_AGENT_SANDBOX=true` sessions reach public addresses only, whatever `WORKER_EGRESS_ALLOW` says. Where the sandbox is on by default (variable unset), that holds only for workspaces that do not own the worker.
- Otherwise private targets follow `WORKER_EGRESS_ALLOW`, like connectors. The worker's own addresses (connector address host, `WORKER_GRPC_HOST`) stay denied.
- Workspace upstream proxies are not used: core refuses the browser tools in such a workspace (above).

## Live view

After every action (a tool not on the read-only list) except `browser_close`, which ends the session, the worker takes a screenshot of the page and core shows it in the conversation's **Browser** panel, one view per session (main agent or subagent). It is never sent to the model and never stored; after a reload the panel fills again with the next action. The picture is dropped when less than 5 s of the call's budget is left or the screenshot fails; the call itself still succeeds.

## Limits and failures

One call has 55 s on the worker from receipt, container start included; core waits 60 s. A response is capped at 16 MiB. The agent gets these texts as the tool's error:

| Situation | Error |
|---|---|
| Worker without the capability, or an older worker | `this worker does not support the browser; upgrade the worker` |
| 8 sessions already live on the worker | `the worker's browser limit (8) is reached; call browser_close on a browser you no longer need, or retry later` |
| 4 sessions of the call's workspace already live on a shared global worker | `this workspace already has 4 browsers open on this worker; close one with browser_close or wait for one to finish` |
| The call's browser already has one action running and two waiting (one page, one action at a time) | `too many browser actions are queued on this browser; wait for the previous ones to finish and retry` |
| 16 browser calls already running on the worker (a call takes its slot only once its browser is free, so calls waiting for one browser never hold slots another needs; separate from the slots of shell commands and tool runs) | `server busy` |
| Image not on the worker yet | `browser image is downloading, retry in a minute` |
| Container could not be created or started (Docker error) | `the browser could not start: <error>` |
| Container did not answer within 10 s of starting | `the browser did not start in time: ...` |
| Call ran out of time on the worker | `timed out; the page state is unknown — take a snapshot before retrying` |
| A forwarded call was not confirmed by the core instance holding the worker within 2 s (core) | `the browser's worker did not answer; retry the action` |
| Core waited 60 s without a result | `the browser call timed out; the page state is unknown — take a snapshot before retrying` |
| Container died (crash, out of memory, removed) | `browser session ended` (the next call starts a new, blank browser) |
| Obscura's reply over 16 MiB (the worker sends this text; core uses the same words if a result it collects passes 16 MiB) | `the browser response was too large (over 16 MiB); ask for less, e.g. a smaller snapshot` |
| Worker shutting down | `the worker is shutting down` |
| Upstream proxy enabled in the workspace | `This workspace routes scan traffic through upstream proxies; agent network tools are not supported with upstream proxies yet.` |
| The session key belongs to a session another workspace opened | `the browser call failed on the worker` (generic on purpose) |
| Obscura reports a tool error | Obscura's own text |

A timeout does not mean the action did not happen, which is why both timeout texts ask for a snapshot first.

With several core instances, a conversation that has no worker yet (no pin) can only get a worker connected to the instance serving the request, the same as shell commands: there is no pick across instances, so if none of the workspace's workers is connected to that instance the call fails with no available worker even when another instance has one. Once pinned, a call that reaches an instance other than the one holding the pinned worker's stream is forwarded to that instance over Redis, so it still reaches the agent's browser. The holding instance confirms it within 2 s. Without that confirmation the waiting instance records the call as abandoned in Redis, and only if the holding instance had not already taken it is it treated as never sent: it ends with `the browser's worker did not answer; retry the action` (a retry runs it again) and the holding instance will no longer send it. If the holding instance took it first, the wait goes on as normal. A confirmed call that gets no result ends with the 60 s timeout text above. Only when the pinned worker is offline (no core instance holds its stream) does the call run on another worker of the workspace, which starts a new, blank browser there. That browser is not closed by core and ends on its idle timeout.

## Removed

The worker no longer contains Chromium, go-rod or a `browser ...` command, and `WORKER_BROWSER_BACKEND` / `WORKER_BROWSER_IMAGE` are not read. A `browser ...` line that reaches the worker as an `execute_remote_command` shell command is refused with `browser is not a shell command: the agent browser is the browser_* tools now` (`worker/internal/worker/remote_execute.go`); it never reaches `sh -c` or a sandbox container.

Core and workers must be upgraded together: see [Upgrading](../upgrading.md).

# Agent Browser

Agents drive a headless browser on a worker by calling `execute_remote_command` with a command that starts with `browser `. The agent-facing guide is the builtin skill `core-api/src/modules/agents/skills/browser/SKILL.md`.

## How it runs

- The remote execute handler (`worker/internal/worker/remote_execute.go`) checks for the `browser ` prefix first, before any shell wrapping or sandbox session. Lines with that prefix are parsed and run in Go against go-rod, so they never reach `sh -c` or a sandbox container.
- The output comes back on the usual stdout/exit channel: exit 0 on success and exit 1 when the action fails. A worker-side failure, such as Chromium failing to start, is reported as an ERROR result. Results are sent under the command's own id, so a slow browser command cannot be attributed to a later one. Core is unchanged: approvals still apply to the raw command, and long output still pages through `read_tool_output`.
- On the `chromium` backend the agent browser is a Chromium process of the worker, launched lazily on the first `browser` command and relaunched if it dies or stops answering a 5-second health check. With the `obscura` backend each session gets its own container instead (see Backends). Scan screenshots use neither: they come from the `screenshot` connector ([screenshot.md](screenshot.md)).

## Backends

`WORKER_BROWSER_BACKEND` picks where sessions run (`browser_backend.go`, `browser_obscura.go`). An invalid value stops the worker at startup.

- `chromium` (default): one incognito context per session in the worker's agent Chromium.
- `obscura`: one `obscura serve` container per session, started by `browser open`. The command and its viewport images are the same as on Chromium.
  - Init: session containers are created with `Init=false` (`obscura serve` runs alone as PID 1 and forks nothing). Connector containers keep the daemon's default, so on a daemon with init enabled, the screenshot connector's leftover-process sweep is limited to obscura's process group (its adapter warns that it is not PID 1).
  - Image: the screenshot connector's image (`ghcr.io/oasm-platform/connector-obscura`). Core sends it with every `browser` command (`RemoteExecuteSubscribeResponse.browser_image`, read from the connector manifest at send time, so `CONNECTOR_IMAGE_REGISTRY` applies to it); `WORKER_BROWSER_IMAGE` (dev only) wins over it when set, and is ignored when empty. With no image, the session runs on Chromium and the worker logs that once. When the engine does not hold the image yet, `browser open` does not pull it inside its 30 s budget: the worker pulls it in the background (with the pre-puller, which also pulls `WORKER_BROWSER_IMAGE` after each join when set) and that session runs on Chromium, with `note: the obscura image is still downloading; this session runs on chromium` under the session line. If a session container fails to start (it exits, never answers `/json/version`, the CDP dial or the create fails), that session also runs on Chromium with `note: obscura could not start on this worker; this session runs on chromium`, and the worker logs a warning naming the image and the error, at most once per image every 10 minutes. If Chromium then fails too, the open's error ends with `(obscura: <why it did not start>)`. A refusal that is not the image's fault (a shared worker that cannot confine the container, the worker's concurrency cap, the command's own timeout) still fails the open.
  - Such a fallback session keeps the policy its container would have had: its Chromium context's proxy is a per-session local hop that sends everything through the egress proxy under its own egress lease (`Manager.LeaseEgress`: a proxy token with a route, public-only on a shared worker, refused by the connector gateway, holding no concurrency slot), revoked when the session ends. So `WORKER_EGRESS_ALLOW`, the deny list and public-only apply; refused requests appear in the session's `BLOCKED` lines. Without an egress proxy the open fails with `obscura is unavailable (<reason>); retry shortly` instead. With the Obscura backend configured, the agent Chromium starts with WebRTC limited to proxied UDP, and checks once per browser that it honours per-context proxies. Sessions that run on Chromium because core sent no image are unchanged (no proxy on a dedicated worker).
  - The container runs `/obscura serve --port 9222 --host 0.0.0.0 --allow-private-network --font-dir /fonts` (the image's fonts for CJK and other scripts) on `WORKER_CONNECTOR_NETWORK` with the agent-lane limits (1 CPU, 512 MiB). The worker waits up to 10 s for `/json/version`, then connects to `ws://<container IP>:9222/devtools/browser` with a random per-session bearer token (`OBSCURA_CDP_TOKEN`, 32 bytes). The session never sends `Browser.close`: closing the websocket and removing the container end it.
  - Each session is an agent-lane execution of `execution.Manager` with its own egress token. It is `Exclusive`: it never takes over a warm container, and releasing it removes the container instead of pooling it. It is not a pool entry and holds none of the connector node budget (80% of the host); the session cap (8) and its Docker limits bound it instead, so open sessions never hold back connector jobs.
  - Labels: `oasm.browser-session=browser-<12 hex>` (a SHA-256 prefix of the session id, never the id itself, which is the session's credential) and `oasm.worker=<owner id>`, plus the runtime's `oasm-managed` and `oasm.worker_id`. `browser close`, the idle TTL and worker shutdown remove the container. After a worker is killed, the startup orphan reconcile removes its leftover session containers.
  - It is used only in node mode with Docker, the egress proxy on, and an internal connector network: the same condition as upstream proxies (`CanRouteUpstream`). Otherwise the worker logs why at startup and uses Chromium. The runtime also refuses a session container that could reach anything but the proxy.
  - Commands: see "Commands on Obscura" below.

### Commands on Obscura

Every `browser` command either works on Obscura or exits 1 with exactly `unsupported on the obscura browser backend: <cmd>`. The workarounds live in `browser_obscura_compat.go`; a Chromium session never takes them. `TestObscuraSessions_Integration` (`OBSCURA_IT=1`) runs every command against `testdata/browser_site` on the real image.

| Command | On Obscura |
|---|---|
| `open`, `sessions`, `close`, `back`, `forward`, `reload`, `url`, `title`, `get *` (but see `get box`), `is *`, `select`, `scroll`, `mouse *`, `wait *`, `tab *`, `cookies *`, `storage *`, `requests`, `console`, `set headers\|credentials\|viewport\|media\|geo` | Same as Chromium. |
| `snapshot` | Same as Chromium in the tab. Inside a frame: unsupported (`snapshot inside a frame`), because `Accessibility.getFullAXTree` ignores `frameId`. |
| `click`, `dblclick`, `hover`, `check`, `uncheck` | The element is scrolled to the middle of the viewport with JS. The click point is the centre of its `DOM.getContentQuads` box (inside an iframe: its client rects plus the iframe's offset). `elementFromPoint` must hit the element or a child, otherwise the command fails with `element is covered by <tag#id>`. Then `Input.dispatchMouseEvent`. A disabled element fails at once instead of waiting. A right click fires `mousedown`/`mouseup` with button 2 but no `contextmenu` event. Inside an iframe Obscura gives inline elements (links) no box, so a plain left click on one is sent from JS (`element.click()`) unless it is disabled, detached or not visible (`checkVisibility` with `visibility` and `opacity`); other clicks on it fail, and so does any element that has a box but lies outside the visible part of the iframe or the tab. In nested iframes the point is moved by every iframe's content-box origin, must lie in the visible part of each iframe and the tab, and the hit test runs in every document on the way, so an overlay over an outer iframe fails the click as covered. Pointer commands inside a transformed iframe fail with `unsupported on the obscura browser backend: <cmd> inside a transformed iframe`: its bounding box and layout size differ, or it or an ancestor has a `transform` beyond a translation, `rotate`, `scale` or (on an ancestor) `perspective`. Obscura 0.2.9 reports neither `zoom` nor `offset-path` in computed style, so an iframe placed by those is not detected and its clicks land wrong. |
| `focus`, `scrollintoview` | JS `scrollIntoView` and `focus()` (`DOM.scrollIntoViewIfNeeded` fails inside an iframe). |
| `fill`, `type`, `press` | Same as Chromium in the tab. Inside a frame Obscura sends keys only to the tab, so `fill`/`type` set the value from JS and fire `input` and `change`, and `press` fires `keydown`/`keyup` on the frame's focused element (no default action, e.g. no form submit). |
| `drag` | Mouse down, move, up between the two centres. There is no drag interception, so HTML5 drag-and-drop events do not fire; mouse handlers do. |
| `find role` | Filters `Accessibility.getFullAXTree` by role and exact name (`queryAXTree` returns nothing). Inside a frame: unsupported (`find role inside a frame`). |
| `find text\|label\|placeholder\|alt\|title\|testid` | Same as Chromium, also inside a frame. |
| `eval` | No `Runtime.compileScript`: whether the code is an expression or a function body is decided by compiling it with `AsyncFunction` in the page. If that throws anything but a `SyntaxError` (a CSP that forbids compiling), the code runs as an expression. Obscura 0.2.9 does not enforce CSP. Inside a frame it runs in the frame's JS context. |
| `frame <t>` | The frame is found in `Page.getFrameTree` and reached through `Page.createIsolatedWorld` (rod's `Element.Frame` dereferences a `contentDocument` Obscura leaves out). On Obscura that "isolated" world is the frame's own JS context. `frame <t>` inside a frame enters a nested frame. When the iframe navigates, its context dies; the next command that acts in the frame (any but `frame main` and the tab-level commands) re-enters it through the iframe element. If an iframe on the way was removed, the session goes back to the main page and that command fails with `the frame navigated or was removed; back on the main page — enter it again with "frame <t>"` (for nested frames, every `frame` step in order). |
| `get box` | Inside an iframe the box is Obscura's content quads, which do not match its layout there; it is reported as is. |
| `set offline on\|off` | No `Network.emulateNetworkConditions`: while offline, `Fetch` intercepts every request of the tab and fails it with `InternetDisconnected`. |
| `set useragent` | Sent in request headers; `navigator.userAgent` keeps Obscura's own. The `Accept-Language` the worker sets on each tab is ignored. |
| `errors` | Obscura reports a page's uncaught errors only as console errors, so `console.error` lines are listed here too. |
| `dialog accept\|dismiss\|status` | Unsupported. Obscura answers `alert`/`confirm`/`prompt` itself and reports no dialog over CDP. |
| Popups | `window.open` returns `null` and no tab opens, so `tab list` never shows a popup. |

Obscura's isolated worlds share the page's JS realm (a main-frame `Page.createIsolatedWorld` sees the page's globals and its overridden `Node.prototype.contains`, `document.elementFromPoint` and `AsyncFunction`), and `DOM.getNodeForLocation` always fails. So the occlusion check and the `eval` syntax check run in the page's own context, and a hostile page can defeat them. The worst outcome is a click that the page silently redirects or an `eval` run in the wrong form. Neither reaches past the session.

## Where it is allowed

Browser commands run on every worker, including a sandboxed one (`WORKER_AGENT_SANDBOX=true`) that core lets serve every workspace. On the `chromium` backend the browser runs inside the worker process, not in the per-session container. There is no host scope: a session may load any site and follow redirects, iframes and popups anywhere. On a sandboxed worker the worker's own network is the platform's, so sessions there reach only public addresses (see Network access).

The agent Chromium is hardened because it loads pages from arbitrary sites (`browser_launch.go`, `browser_sessions.go`):

- It starts with only the environment it needs (`PATH`, `HOME`, locale, temp dirs), not the worker's (API key, tokens).
- On a sandboxed worker, WebRTC may not send UDP outside the proxy (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`).
- Downloads are denied in every session context.

This narrows, but does not remove, the risk of running it next to the worker. A Chromium exploit in a renderer still runs as the worker user, which on a sandboxed worker can reach `docker.sock` and the join token.

## Sessions

- Core creates a new remote-exec session for every command. Browser state is therefore keyed by its own id, `b-<32 hex>`, which `browser open <url>` returns. Every later command passes this id with `-s`.
- The id is the only credential for a session. `browser sessions` reports only how many sessions are open, never their ids, so that on a shared worker one conversation cannot find another's session.
- Each session is a separate incognito browser context, or its own Obscura container, so cookies and storage are not shared between sessions.
- Limits (in `browser_sessions.go` and `browser_cmd.go`):
  - a session is idle-closed after 10 minutes;
  - at most 8 live sessions per worker;
  - each command times out after 30 seconds by default, and `--timeout` allows up to 55 seconds (core stops waiting at 60 seconds);
  - a command still running 3 seconds after its timeout closes its session. rod's mouse and keyboard calls ignore the command's context, so a page that stops answering (an endless script, a stuck dialog) would otherwise hold the session and a remote-exec slot forever. Each session's pages run on a session context, and cancelling it aborts every CDP call pending in the session;
  - each session keeps the last 200 lines of its console, error and request logs.
- Sessions live in memory only and are lost when the worker restarts (their Obscura containers are removed at the next start).

## Network access

On the `obscura` backend, a session reaches the network only through the worker egress proxy. The container gets the proxy only as `OBSCURA_PROXY` (`socks5h://oasm:<execution token>@<worker>:<egress port>`, so names resolve at the proxy). It gets no `HTTP(S)_PROXY`, `ALL_PROXY` or `NO_PROXY`: Obscura honours `NO_PROXY`, and the connector bypass list names the worker's own address. The proxy credential is never in argv. The egress policy applies to every request, including redirects, subresources and iframes: private targets are denied unless in `WORKER_EGRESS_ALLOW`, and the worker's own addresses are always denied. On a sandboxed worker the session's execution is public-only (`JobSpec.PublicOnly`), so `WORKER_EGRESS_ALLOW` does not apply to it. Refused requests are logged by the egress proxy; they are not listed in the command output yet.

The rest of this section is the `chromium` backend. On a workspace's own worker, sessions use no proxy and reach whatever the worker can reach, including its localhost and private network.

On a sandboxed worker, each session's browser context sends all of its traffic through a small forward proxy dedicated to that session (`browser_proxy.go`, set via `Target.createBrowserContext` `proxyServer`, with `<-loopback>` so localhost is proxied too). The proxy forwards any host but checks the address each connection actually dials, after DNS. Only public addresses pass. Loopback, private, link-local (including cloud metadata), carrier-grade NAT and other special-purpose ranges are refused, so a public name that resolves to a local address is refused too. Because the check happens in the proxy rather than per page, it also covers redirects, iframes, popups, workers and WebSockets. `open` refuses `localhost` and non-public IPs up front, and refused requests from pages are listed in the command output.

At each launch on a sandboxed worker, the worker checks that the browser really routes a context through its proxy, by loading an unresolvable `.invalid` URL that only the proxy can answer. A browser that ignores the proxy is refused (go-rod's Chromium 128 on Windows does), because its sessions could reach local addresses. On such a host the shared-worker integration test skips.

## Live view for the user

After every command that runs in an open session (all but `close`), the worker captures the active tab's viewport as a JPEG, scaled to at most 1280 px wide (`browserSession.screenshot`). It sends the image as a `REMOTE_EXECUTE_RESULT_IMAGE` result before the command's EXIT. The image is a live view for the user only. It is never stored, and never reaches the model:

1. Core publishes the image bytes as base64 on the command's Redis result channel. `RemoteExecuteService` returns the last image with the result but does not pass it to live terminal listeners.
2. `execute_remote_command` keeps the image out of its result, and emits it as `browser-screenshot` on the run's emitter. The event names the browser session: the `-s b-<id>` of the command, or the `session: b-<id>` line `browser open` prints.
3. A subagent run has an emitter of its own. `AgentsSubagentsService` adds the subagent's id and name to each of its screenshots and hands them to the conversation's live run (`subscribeScreenshots`).
4. The run streams both as a transient `data-browser-screenshot` chunk, which is not saved with the message. The stream buffer does not record it for replay either: `publishLive` hands it only to clients resuming at that moment.
5. The console keeps the latest picture of each session in memory (`useAgentChat().browserScreenshots`, at most 8). The Browser tab of the chat side panel shows every session, the main agent's and the subagents', in the order they started, labelled with the agent and the session id. After a reload or a conversation switch, the tab stays empty until the next browser command.

A subagent's screenshots reach the console only while a run of the conversation is streaming on the instance that runs the subagent, like its status updates.

A failed capture only drops the picture; the command's result is unchanged.

## Not supported

- Returning screenshots, PDFs or downloads to the agent. The agent's output is text only.
- Keeping screenshots: the live view is gone after a reload.
- File upload.
- Traces or HAR capture.
- Keeping sessions across a worker restart.

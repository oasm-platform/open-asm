---
name: command-execution
description: How to run security tools on the conversation's worker — built-in tools with execute_remote_command, connector tools with run_tool_connector, shell utilities, output paging, and the scripted-spray pattern for trial-heavy classes. Load before running any tool or command.
---

# Running tools and commands

The worker runs tools through two separate calls. Which one to use depends on the tool's `type`.

## 0. Goal and todo first

In Agent mode the main agent keeps a goal and a todo list (a subagent keeps its steps in its head and its notebook):

1. `set_todos(todos)` — the goal is generated from the request and pinned above the list already (e.g. "Find which web ports of api.example.com are open and what serves them"); the todos name the outcome each one produces. The first todo of a security test is "List the available tools".
2. `transition_todo(id, "in_progress")` on the todo a command belongs to, before running it.
3. `transition_todo(id, "completed")` once that todo's output is in hand, then the next one. `append_todo(content)` adds work you discover on the way.

Run only the commands the current todo needs, and check their output against the pinned goal: a command that does not move toward it does not belong in this list.

| Need | Use |
|---|---|
| A tool with `type: built_in` (none today) | nothing in chat: it runs only in scan jobs |
| A page view | `browser_navigate` (load the `browser` skill; the `screenshot` connector runs only in scan jobs) |
| A tool with `type: connector` (including `subfinder`, `httpx`, `naabu`) | `run_tool_connector` with the tool's `name` and a target |
| A basic OS utility (DNS lookup, simple HTTP request, `ping`, `whois`) | `execute_remote_command` |
| A scripted spray or a loop of requests | `execute_remote_command` with a script file, not one command per payload |
| Workspace data (assets, ports, technologies, vulnerabilities) | the workspace data tools — no worker needed |
| A public web page | `retrieve_web_page` |

## 1. List the tools and read their type

1. Call `display_available_tools`: it lists only the tools the agent can use in this workspace, with each connector's `config` fields.
2. Look at each tool's `type`: `built_in` → section 2, `connector` → section 3. Decide from `type` only, never from the name.

If the tool you need is not listed, tell the user which one and that it can be installed from the Tools page.

## 2. Built-in tools and shell commands: `execute_remote_command`

No tool is built in today; a built-in tool would run only in scan jobs. Scan screenshots come from the `screenshot` connector, which also runs only in scan jobs, and the shell has no `screenshot`. To show the user a page during a chat, use `browser_navigate` (load the `browser` skill); there is no `browser` shell command. The page appears in the user's Browser tab, and you get its text, not the image. `subfinder`, `httpx` and `naabu` are connectors (section 3): the worker has no binaries for them, so do not run them here.

- Non-interactive, no PTY, about 60 seconds per command: keep scope small (one target, rate limits, timeouts).
- Check `exitCode`, `stdout` and `stderr`; a "command not found" means the tool is not there — do not retry variants of it, and never install anything.
- The same call runs basic OS utilities (`dig`, `curl -sS -i`, `ping -c 3`, `whois`, `grep`, `jq`).
- Long-running work belongs in one bounded command, not a background process left running.

## 3. Connector tools: `run_tool_connector`

1. Run one with `run_tool_connector(tool, target)`; `tool` is the connector's `name` (its description lists the accepted slugs).
2. Fit the run to the task with `config`: read the connector's `config` fields and set the ones the task needs (a match regex, ports, severity, depth, rate). Leave the rest at their defaults.
3. Fields marked `secret` never go in `config`; they come from a config profile (`list_tool_config_profiles`, then `configProfileId`, or the default profile). If a run is refused for missing required fields, set the non-secret ones in `config`; for secret ones, tell the user which fields the profile needs.
4. Output is capped at the first 8KB. When `truncated` is true, call `read_tool_output(runId, pattern)` to pull the lines you need instead of paging through everything.

Example: `run_tool_connector(tool: "subfinder", target: "example.com")`, `run_tool_connector(tool: "naabu", target: "example.com", config: { topPorts: "1000" })`.

Never run a connector's binary through `execute_remote_command`, and never pass a built-in tool to `run_tool_connector`.

## 4. The scripted spray

Trial-heavy classes — SQLi, XSS, XXE, SSRF, RCE, auth/JWT, deserialization — are never tested payload-by-payload by hand. Write a script and run it once:

- Generate the corpus: the encoder set (URL, double-URL, unicode, base64, hex, HTML entity), the wrapper/comment set, the case variants, and the tool's own payload files where available.
- Iterate with bounded concurrency (a handful at a time), randomized order, rotated headers, and backoff on 429/5xx.
- Log one line per request: status, length, timing, and whether the marker reflected. Deduplicate by response similarity.
- Print the shortlist, then confirm the survivors individually with `curl -sS -i` so the evidence is a clean request/response pair.

Write the script to a file and run it (`python3 spray.py`, `bash spray.sh`); do not chain a hundred `curl` calls into one shell line. Keep the script and its output under the worker's working directory so a later command can read it.

## Reading output

The model gets the first 8KB of stdout. When `truncated` is true, the full output is kept for an hour under its `runId`: use `read_tool_output` with a `pattern` and, for JSON lines, `fields` to keep only the keys you need. Extract the facts and store them; never paste the dump into a plan step, an answer or a subagent brief.

## Reading the HTTP log

HTTP requests that `execute_remote_command` sends through the worker's egress proxy are logged per conversation. Instead of re-running a command with `-v`, call `list_http_requests` (filter by `runId` of the command, `host`, `path`, `statusCodes`, `outcome`, `errorsOnly`) to see what was really sent, what the proxy refused (`denied`) and what failed upstream (`upstream_error`), then `get_http_request(id)` for the headers and body that confirm or reject a finding. A missing row is not proof a request was not sent: tools that ignore `HTTP(S)_PROXY`, sandboxed commands and `run_tool_connector` are not logged, HTTPS rows without `tlsIntercepted` carry the CONNECT only, and the last rows of a command arrive with a short delay.

## Approvals

A command or tool call may wait for the user's approval. If it is rejected, do not retry it — follow what the user said, or ask how to proceed.

## Safety

- Nothing destructive, no denial of service, no persistence, no changes to the worker.
- Rate-limit everything that talks to a target; an outage you caused is an incident, not a finding.
- Save results you will reuse with `stm_write`.
- A result outside the goal (an unexpected host, an unrelated service) goes in the report as a next step, not into new commands.

# Agent Browser

The worker hosts no browser. Its agent Chromium, the `browser ...` command and the worker-side Obscura session backend are removed, and so are `WORKER_BROWSER_BACKEND` and `WORKER_BROWSER_IMAGE`.

The agent browser moves to the Obscura connector: the agent calls Obscura's own MCP tools (`browser_navigate`, `browser_snapshot`, ...) in a per-session connector container. This page will describe it once that lands.

A `browser ...` line that still reaches the worker as an `execute_remote_command` shell command is refused with the error `browser is not a shell command: the agent browser is the browser_* tools now` (`worker/internal/worker/remote_execute.go`); it never reaches `sh -c` or a sandbox container.

Scan screenshots come from the `screenshot` connector: [screenshot.md](screenshot.md).

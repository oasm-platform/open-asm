---
name: browser
description: Drive a headless browser (Obscura) with the browser_* tools. Covers JavaScript-heavy pages, logins, forms, clicks, tabs, cookies, storage, console and network logs. Load before testing a web app interactively.
---

# Browser

The `browser_*` tools drive Obscura, a headless browser on the conversation's worker. Each tool's description is Obscura's own; read it for the arguments. Agent mode only.

Use `retrieve_web_page` for a static page you only need to read. Use the browser when the page needs JavaScript, a login, clicks or form input, or when the finding depends on what the *page* does with the response rather than what the server sent.

## Your browser

- You have one browser of your own: the main agent one per conversation, each subagent run its own. Nobody else drives it, and its cookies and storage are yours alone.
- It starts with your first browser call (the first call can take a few seconds) and keeps its state between calls.
- It ends after 10 minutes without calls, when the worker restarts, or when you call `browser_close` (a subagent's browser also closes when the run ends). The next call then starts a blank browser: logins are gone.
- A worker runs at most 8 browsers; a shared worker gives one workspace at most 4 of them (your subagents' browsers count too). When a limit is reached the call says so: call `browser_close` on yours when you are done, or retry later.
- Tabs (`browser_tab_new`, `browser_tab_switch`) live in your browser; treat them as one user. For a second identity, save the first with `browser_storage_state` and restore it later with `browser_set_storage_state`, or dispatch a subagent with its own browser.

## The loop

1. `browser_navigate` to the URL.
2. `browser_snapshot` (or `browser_interactive_elements` for just what you can act on). Elements come with refs.
3. Act by ref: `browser_click`, `browser_fill`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`.
4. Snapshot again after any navigation or change before the next action.

Refs are opaque and expire: use only refs from the latest snapshot of the current page, never build one yourself, and re-snapshot when one is not found. Pass a CSS `selector` only when there is no ref.

A reply over 64 KiB is cut with a `[truncated: ...]` note: ask for less (`max_chars`, `limit`, a narrower selector or expression) rather than dumping whole documents with `browser_evaluate`.

For reading, `browser_markdown`, `browser_links`, `browser_search`, `browser_extract` and `browser_detect_forms` are cheaper than a full snapshot. `browser_network_requests` and `browser_console_messages` show what the page did; `browser_get_cookies` and `browser_storage_state` its session.

## Network

- The browser reaches the internet only through the worker's egress proxy. Private and internal addresses follow the worker's egress policy: a shared (sandboxed) worker reaches only public addresses; to test an internal app the user needs a worker of their own.
- Page WebSockets do not work.
- Not available while the workspace routes scans through upstream proxies.

## Timeouts

A call has about 55 seconds. A call that times out reports that the page state is unknown: take a snapshot before retrying, because the action may have happened.

## What the user sees

After every action (not after reads) the user's Browser panel shows the page. You never get the image: read the page with the tools above.

## Rules

- Never invent credentials. Use only credentials the user or the task gave you.
- Never spray payloads through the browser. Trial-heavy work belongs in a script over `execute_remote_command`; the browser is for flows that need a real render.
- `browser_evaluate` runs in the page: use it to read state (tokens, storage, feature flags), not to fake what the user would do.
- A blocked or failed request, a proxy error page or a WAF interstitial is not target behaviour and not evidence.
- Close your browser with `browser_close` when you are done.

## Example: log in, capture the API

```
browser_navigate {"url": "https://app.example.com/login"}
browser_interactive_elements {}
browser_fill_form {"fields": [{"ref": "<email ref>", "value": "analyst@example.com"}, {"ref": "<password ref>", "value": "<password from the user>"}], "submit_ref": "<sign-in ref>"}
browser_wait_for_text {"text": "Dashboard"}
browser_network_requests {}
browser_storage_state {}
browser_close {}
```

Then test the object ids the requests revealed with `curl` from a second identity, and keep both outcomes separate in the evidence.

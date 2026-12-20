# Screenshot Connector

Scan screenshots come from the preinstalled `screenshot` connector. It renders one web URL in the Obscura headless browser (0.2.9) and returns a JPEG of the page. It used to be a built-in tool that the worker ran with its own Chromium; that code and Chromium are removed from the worker.

- Image: `ghcr.io/oasm-platform/connector-obscura:0.2.9` (source: `screenshot/obscura` in `oasm-connectors`). `CONNECTOR_IMAGE_REGISTRY` on core-api rewrites the `ghcr.io/oasm-platform/` prefix for a mirror.
- Manifest: slug `screenshot`, `preinstalled: true` (every workspace has it, it cannot be uninstalled), `agentTool: false`, `egress: proxy`. Defaults: 500m CPU, 512Mi memory, 60 s timeout.
- Input: one absolute `http` or `https` URL (`inputs.target`, the `web` kind). The workflow planner builds it from the service's latest good HTTP probe.

## Requirements

A node-mode worker (`WORKER_MODE=node`) with access to Docker. A CLI-mode worker runs no scan tool, so it never takes screenshot jobs. A node-mode worker pulls the image in the background after it joins core.

## How it runs

The connector starts `obscura serve` inside its container and drives it over CDP: viewport 1920×1080, navigation timeout 30 s, JPEG quality 80. The whole run is bounded at 45 s.

All of the page's traffic (document, subresources, `fetch`/XHR, iframes, redirects) goes through the worker egress proxy. So:

- private targets are denied unless they are in `WORKER_EGRESS_ALLOW`;
- in a workspace with enabled upstream proxies, the page loads through those proxies (see [upstream-proxies.md](upstream-proxies.md)).

## Output

One finding, `{"screenshot": "<base64 JPEG>", "url": "<target>"}`. core stores the image in the `screenshot` bucket and sets `asset_services.screenshotPath`, as it did for the built-in tool.

| Outcome | Result |
|---|---|
| Page rendered (any HTTP status) | JPEG stored |
| Page did not load in 30 s, script never yields, browser crashed while loading the page | Empty screenshot; the job succeeds with no data |
| Browser failed to start, or did not accept the CDP connection before navigation | Retryable error; after the retries the job fails |
| Egress proxy failure (proxy unreachable, request denied, name not resolved, target refused) | Retryable error; after the retries the job fails |
| Invalid target (not an absolute http/https URL) | Job fails, not retried |

A denied private target and a dead host look the same from inside the container, so both are retried and then fail instead of producing an empty screenshot.

## Upgrading

Tool sync converts the old built-in `screenshot` row in place: it keeps its id, so pipelines, workflows and screenshot history stay. See [Upgrading](../upgrading.md).

# Security Policy

## Supported Versions

OASM is pre-1.0 (`0.0.1` in `package.json`). Only the latest `main` branch and the most recent [release](https://github.com/oasm-platform/open-asm/releases) receive security fixes. There is no LTS series.

| Version | Supported |
|---------|-----------|
| Latest `main` / latest release | ✅ |
| Older releases / tags | ❌ |

## Reporting a Vulnerability

**Use GitHub's private vulnerability reporting** — [open a draft Security Advisory](https://github.com/oasm-platform/open-asm/security/advisories/new). This keeps details private until a fix is ready. There is no dedicated security email address; do not post exploit details in public issues or Discord.

If the issue is clearly **not sensitive** (hardening idea, dependency bump, theoretical concern with no exploit path), a public [bug report](https://github.com/oasm-platform/open-asm/issues/new?template=bug-report.yml) is fine.

### What to include

- Affected component (`core-api`, `console`, `worker`, `oasm-connectors` manifest) and version/commit.
- Steps to reproduce or proof of concept.
- Impact assessment: what an attacker gains (data access, cross-tenant access, RCE, auth bypass).
- Your environment if relevant (Docker Compose, dev mode, production build).

### What to expect

- Reports are triaged by maintainers via the private advisory thread.
- There is **no formal SLA** — response time depends on severity and maintainer availability.
- Once triaged, fixes land on `main` and ship with the next release; reporters are credited unless they opt out.

## Scope Notes

- **Worker Docker socket is by design.** The worker mounts `/var/run/docker.sock` to spawn connector containers (`docker-compose.yml`, `worker/internal/runtime/docker.go`). The socket is root-equivalent on the host — only run trusted connector images, never expose the worker to untrusted networks.
- **Agent shell commands run in a sandbox container by default.** A node-mode worker with Docker gives each agent session its own container without the worker's environment, files or Docker socket (`worker/internal/runtime/agent_sandbox.go`). Without Docker, in CLI mode, or with `WORKER_AGENT_SANDBOX=false`, commands run on the worker's host as the worker's own user: they can read what that user can read, including the worker's token and key files, and use the Docker socket if the worker can. The worker strips its own variables from their environment and protects its memory on Linux, but that is no boundary between two processes of one user. Run a host-mode worker only where you would give the agent that user's shell. `WORKER_AGENT_SANDBOX=true` guarantees the sandbox: without a working engine commands fail instead of running on the host.
- **Secrets live in `.env`, never in git.** `BETTER_AUTH_SECRET` signs sessions and email verification links, and the last `ENCRYPTION_KEYS` entry encrypts stored credentials; outside local development the API refuses to start unless both are random 32+ character values. `WORKER_API_KEY` must match what the API expects. Leaked-key rotation is an operator responsibility.
- **`.env` / deployment misconfiguration is out of code scope** for reports — flag it as a docs issue instead, unless the defect is in source code (e.g. an insecure default constant).

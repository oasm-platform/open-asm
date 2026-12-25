export const BEFORE_HOOK_KEY = Symbol('BEFORE_HOOK');
export const AFTER_HOOK_KEY = Symbol('AFTER_HOOK');
export const HOOK_KEY = Symbol('HOOK');
export const AUTH_INSTANCE_KEY = Symbol('AUTH_INSTANCE');
export const AUTH_MODULE_OPTIONS_KEY = Symbol('AUTH_MODULE_OPTIONS');
export const ROLE_METADATA_KEY = Symbol('ROLE_METADATA_KEY');
export const DEFAULT_PORT = 6276;
export const DEFAULT_GRPC_PORT = 16276;
export const API_GLOBAL_PREFIX = 'api';
export const APP_NAME = 'Open Attack Surface Management';
export const DEFAULT_ADMIN_ID = '00bd7b24-2f88-4e2f-84e0-835bf28e7905';
export const WORKER_TIMEOUT = 60000; // milliseconds
/**
 * `WorkersService.alive` writes `workers.lastSeenAt` at most this often. The
 * Alive stream ticks every 10 s, so every worker cost a write per tick; the
 * sweep only needs the timestamp to stay under WORKER_TIMEOUT.
 */
export const LAST_SEEN_WRITE_INTERVAL_MS = 30_000;
/**
 * Lifetime of a one-time worker join key, in seconds. A key is consumed by the
 * first successful join; rotating replaces it with a fresh one.
 */
export const WORKER_JOIN_KEY_TTL_SECONDS = 300;
/** Redis key holding a join key's record: `workers:api:<apiKey>`. */
export const WORKER_JOIN_KEY_PREFIX = 'workers:api:';
/** Redis alias from a join key's public id to the key: `workers:api-id:<id>`. */
export const WORKER_JOIN_KEY_ID_PREFIX = 'workers:api-id:';
/**
 * Redis channel prefix for live events meant for one user's own connections:
 * `events:user:<userId>`. Carries events that have no workspace, so they
 * cannot travel on the event bus (a global worker joining with an admin's key).
 */
export const USER_EVENT_CHANNEL_PREFIX = 'events:user:';
export const LIMIT_WORKSPACE_CREATE = 5;
export const API_KEY_LENGTH = 36;
export const API_KEY_HEADER = 'x-oasm-api-key';
/**
 * Header that overrides the browser's Accept-Language for the response
 * language (`?lang=` still wins). A value that is not a shipped language is
 * ignored.
 */
export const LANGUAGE_HEADER = 'x-custom-lang';
export const API_KEY_TOKEN_PREFIX = 'oasm_';
/** Token `oasm_<public id>_<secret>`: length of the base62 public id that finds the key row. */
export const API_KEY_PUBLIC_ID_LENGTH = 12;
/** Length of the base62 secret (~256 bits) that is never stored, only hashed. */
export const API_KEY_SECRET_LENGTH = 43;
/** Trailing characters of the secret kept for display (~18 of its ~256 bits). */
export const API_KEY_LAST_CHARS_LENGTH = 3;
/** Longest API key name, after trimming. */
export const API_KEY_NAME_MAX_LENGTH = 100;
export const API_KEY_MAX_ACTIVE_PER_MEMBER = 25;
/** Longest allowed expiry when a key has one; a key may also never expire. */
export const API_KEY_MAX_TTL_DAYS = 365;
export const API_KEY_DEFAULT_TTL_DAYS = 90;
/** Wrong-token attempts per client IP within the window before AuthGuard answers 429. */
export const API_KEY_AUTH_FAILURE_LIMIT = 20;
export const API_KEY_AUTH_FAILURE_WINDOW_SECONDS = 300;
/** Minimum gap between two requests of one key (1 request/second); no total cap. */
export const API_KEY_MIN_INTERVAL_MS = 1000;
export const API_KEY_LAST_USED_THROTTLE_MS = 60_000;
/**
 * The one message every API key failure carries: a wrong, revoked, disabled,
 * expired or owner-less key is indistinguishable to the caller.
 */
export const INVALID_API_KEY_MESSAGE = 'Invalid API key';
/** Owner name shown when the owner's user record is gone. */
export const UNKNOWN_USER_NAME = 'Unknown user';
/**
 * Scopes an API key never holds, whatever its owner holds: key management,
 * membership and workspace administration, the secrets and credentials of
 * integrations and proxies, and what drives workers, agents or audit data.
 * Enforced when a key is issued and again on every use (`effectivePermissions`,
 * `ApiKeyScopes.restore`), so a key issued before this list grew loses a scope
 * the moment it is added. No `@ApiKeyAccess()` route may require one
 * (api-key-allowlist.spec.ts).
 */
export const API_KEY_FORBIDDEN_SCOPES: readonly string[] = [
  '*',
  'apikey.write',
  'apikey.manage',
  'member.write',
  'invitation.write',
  'workspace.delete',
  'workspace.config',
  'integration.read',
  'integration.write',
  'proxy.read',
  'proxy.write',
  'worker.read',
  'worker.write',
  'agent.write',
  'artifact.manage',
  'job.delete',
  'audit.read',
];
/**
 * Lifetime of a presigned download link, in seconds. A signed URL is a bearer
 * credential, so it is short-lived; shared by artifact and report downloads.
 */
export const PRESIGNED_DOWNLOAD_TTL_SECONDS = 5 * 60;
export const WORKER_TOKEN_HEADER = 'worker-token';
/**
 * How long `GrpcWorkerTokenGuard` trusts a worker token it checked, per
 * instance. Every claim and result is a gRPC call, so without it each one cost
 * a `workers` lookup; with it a deleted worker keeps working here for at most
 * this long.
 */
export const WORKER_TOKEN_CACHE_MS = 10_000;
/**
 * gRPC metadata a worker sends on RemoteExecuteSubscribe ("1") when it runs
 * agent shell commands inside a per-session sandbox container. A global
 * worker serves agents only with it.
 */
export const AGENT_SANDBOX_HEADER = 'x-agent-sandbox';
/**
 * gRPC metadata a worker sends on RemoteExecuteSubscribe ("1") when it
 * understands REMOTE_EXECUTE_SUBSCRIBE_EVENT_PING. Only those workers get
 * keepalive pings, so older ones never log an unknown event type.
 */
export const REMOTE_EXECUTE_KEEPALIVE_HEADER = 'x-remote-execute-keepalive';
/**
 * Ban reason that marks an account made through public sign-up and not yet
 * approved by an admin. Approving is unbanning.
 */
export const PENDING_APPROVAL_REASON = 'Pending approval';
/** Public path of the technology icons bundled in `resources/webappanalyzer`. */
export const TECHNOLOGY_ICONS_PATH = '/api/static/technologies/';
export const GET_WORKSPACE_MCP_TOOL_NAME = 'get_workspaces';
export const WORKSPACE_COOKIE_NAME = 'wid';
export const WORKSPACE_HEADER_NAME = 'X-Workspace-Id';
export const CACHE_STATIC_RESOURCE = 14 * 24 * 60 * 60; // 14 days in seconds
export const BOT_ID = '019b3ae4-189e-7dfe-b10e-20d847717733';
export const BOT_EMAIL = 'bot@oasm.local';
export const BOT_NAME = 'Cai';
export const GITHUB_REPO = 'oasm-platform/open-asm';
export const GIT_REPO_URL = `https://github.com/${GITHUB_REPO}`;
export const DOCS_URL = 'https://docs.oasm.io';
export const HOME_PAGE_URL = 'https://oasm.dev';
export const DEFAULT_ENCRYPTION_KEY = 'OASM_DEFAULT_ENCRYPTION_KEY';

// --- Jobs registry ---------------------------------------------------------

/**
 * Hard ceiling on a single batched job claim. A worker sizes its claim from its
 * free concurrency slots, but must never be able to drain an unbounded slice of
 * the queue in one request.
 */
export const MAX_JOB_CLAIM_SIZE = 100;

/**
 * How long a worker row may be served from cache during job claims. Kept short
 * because the row carries the routing fields (`internalNetworkId`, `tool`) that
 * decide which jobs a worker may claim — a long TTL lets a worker keep claiming
 * for a scope it no longer has.
 */
export const WORKER_CLAIM_CACHE_MS = 5_000;

/**
 * Jobs per INSERT when a step creates its jobs. One statement for a whole step
 * overflows Postgres' 65,535 bind parameters (a job row binds ~16) somewhere
 * past four thousand jobs, and TypeORM's `save()` spends minutes preparing a
 * step of 50,000 before it fails.
 */
export const JOB_INSERT_CHUNK = 1_000;

/**
 * Run advances one core-api instance runs at once (`RunAdvanceGate`). An
 * advance holds a pooled connection for its transaction and borrows more while
 * it holds the run's lock, so this must stay well under the pool size: with
 * the default pool of 10, ten unbounded advances queued on one run's lock left
 * the lock holder waiting forever for a connection.
 */
export const MAX_CONCURRENT_RUN_ADVANCES = 4;

/**
 * `JobResultProcessor` jobs one core-api instance runs at once. Each holds a
 * pooled connection while it syncs a result, so it stays under `DB_POOL_SIZE`
 * together with the run advances (see `database-config.spec.ts`).
 */
export const JOB_RESULT_CONCURRENCY = 20;

/**
 * Postgres connections per core-api instance. The `pg` default of 10 was the
 * ceiling for results, claims and HTTP together. Postgres `max_connections`
 * must cover every instance: instances x DB_POOL_SIZE plus headroom.
 */
export const DB_POOL_SIZE = 30;

/**
 * How far back the dashboard timeline looks. The timeline query runs two window
 * functions over every job of the workspace and then keeps only the newest 15
 * groups, so without a bound it scans the whole job history on every dashboard
 * load.
 */
export const TIMELINE_LOOKBACK_DAYS = 30;

/**
 * How many times a FAILED job may be automatically requeued before it is left
 * failed for a human to look at. Mirrors the increment in
 * `JobsRegistryService.handleJobError`.
 */
export const JOB_MAX_RETRIES = 4;

/**
 * Whether the stale-worker sweep (`WorkersService.resetStuckAndFailedJobs`)
 * requeues a FAILED job. Its SQL must say the same: a cancel relies on this to
 * stop the retries of a failed job.
 */
export const isRetriedFailedJob = (job: {
  retryCount: number;
  hasAsset: boolean;
}): boolean => job.retryCount < JOB_MAX_RETRIES && job.hasAsset;

/**
 * Cap on the running jobs returned per worker detail response. The console
 * polls that endpoint, so the payload is bounded on purpose; `currentJobsCount`
 * still reports the true total.
 */
export const MAX_RUNNING_JOBS_PER_WORKER = 20;

/**
 * Age at which terminal jobs are pruned from `jobs` (~6 months).
 *
 * Their `job_histories` rows are deliberately NOT pruned: `http_responses`,
 * `discovered_urls` and `ports` reference a history with ON DELETE CASCADE, so
 * deleting a history would destroy the workspace's actual scan results.
 */
export const JOB_RETENTION_DAYS = 6 * 30;

/**
 * Rows removed per retention statement. Chunking keeps a first run on a large
 * `jobs` table from holding locks for the whole prune.
 */
export const JOB_RETENTION_DELETE_BATCH = 10_000;

/**
 * Age at which a pending job of an idle run is given up on (6 hours). Idle
 * means no job of the run is running or reached a terminal state within the
 * same window, so a large run that is still draining is never touched. Without
 * it, jobs no worker can claim stayed pending forever (#936).
 */
export const JOB_PENDING_EXPIRY_MINUTES = 6 * 60;

/** Jobs expired per statement by the pending-expiry sweep. */
export const JOB_PENDING_EXPIRY_BATCH = 1_000;

/** `job_error_log` message of a job the pending-expiry sweep cancelled. */
export const JOB_PENDING_EXPIRY_REASON = 'No eligible worker claimed this job';

// --- Event bus -------------------------------------------------------------

/** Redis Stream key every event lands on (`EventBridgeService` publishes here). */
export const EVENT_BUS_STREAM = 'oasm:events';

/**
 * CloudEvents `source` for the core-api process. Absolute URI because the spec
 * RECOMMENDS it, and fixed because uniqueness comes from `id` (a fresh UUID per
 * event), not from the source.
 */
export const EVENT_BUS_SOURCE = 'oasm://core-api';

/**
 * Stream retention: `MAXLEN ~ n` on every XADD plus a 7-day TTL on the key.
 *
 * `~` is an approximate trim (Redis may keep a few extra entries per
 * macro-node), which is what makes retention O(1) instead of O(n) — the
 * alternative is a full trim on every write. 7 days is a LOWER BOUND on
 * replay: anything older is read from `audit_events`, which the retention
 * service keeps for 90 days.
 */
export const EVENT_BUS_MAXLEN = 100_000;
export const EVENT_BUS_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Dead-letter stream per workspace: `oasm:events:dlq:{workspaceId}`. */
export const eventBusDlqKey = (workspaceId: string): string =>
  `oasm:events:dlq:${workspaceId}`;

/**
 * Consumer group names live in {@link EventBusGroup} (`common/enums/enum.ts`),
 * not here: a group name is shared between the lane's config and its consumer
 * loop, so it is a closed set rather than a bag of constants. An `email` group
 * is deliberately absent until a mail transport exists — see the enum.

/** Consumer loop: entries per XREADGROUP call and the BLOCK timeout. */
export const EVENT_BUS_READ_COUNT = 16;
export const EVENT_BUS_READ_BLOCK_MS = 5_000;

/**
 * Retry policy for a handler that throws: the entry stays in the group's PEL,
 * and once it has been idle this long another instance claims it with
 * XAUTOCLAIM. After EVENT_BUS_MAX_ATTEMPTS deliveries it goes to the DLQ
 * instead of retrying forever.
 */
export const EVENT_BUS_CLAIM_MIN_IDLE_MS = 30_000;
export const EVENT_BUS_MAX_ATTEMPTS = 5;

/**
 * Distributed lock guarding the `audit` consumer loop. Held per read cycle
 * rather than for process lifetime: the group must run on exactly ONE instance
 * to keep the materialized view strictly ordered, but a lifetime lock would
 * strand the loop on whichever instance won the boot race and never fail over.
 */
export const EVENT_BUS_AUDIT_LOCK_KEY = 'event-bus:audit-consumer';
export const EVENT_BUS_AUDIT_LOCK_TTL_MS = 10_000;
/** Per-file upload limit for workspace files; keep below the console nginx client_max_body_size (100m). */
export const ARTIFACT_MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Default per-workspace storage quota; platform admins can override it per workspace. */
export const ARTIFACT_WORKSPACE_QUOTA_BYTES = 1024 * 1024 * 1024;

// --- Password confirmation (issue #1001) ----------------------------------

/** httpOnly cookie holding the signed proof that the user re-entered their password. */
export const PASSWORD_CONFIRMATION_COOKIE_NAME = 'password_confirmation';
/** How long a password confirmation stays valid, in seconds (15 min). */
export const PASSWORD_CONFIRMATION_TTL_SECONDS = 15 * 60;
/** Password confirmation requests allowed per client IP within the window. */
export const PASSWORD_CONFIRMATION_IP_LIMIT = 3;
export const PASSWORD_CONFIRMATION_IP_WINDOW_SECONDS = 10;
/** Wrong passwords allowed per user within the window before requests answer 429. */
export const PASSWORD_CONFIRMATION_FAILURE_LIMIT = 10;
export const PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS = 15 * 60;
/** Redis key counting wrong password confirmation attempts of one user. */
export const PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX =
  'password-confirmation-fail:';
/** Redis key counting password confirmation requests of one client IP bucket. */
export const PASSWORD_CONFIRMATION_IP_KEY_PREFIX = 'password-confirmation-ip:';
/** Response code telling the console to prompt for the password and retry. */
export const PASSWORD_CONFIRMATION_REQUIRED_MESSAGE =
  'Password confirmation required';
/** Refusal shown (without prompting) while an admin impersonates someone. */
export const PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE =
  'Password confirmation is not available while impersonating a user';
/** Wrong password answer, also used for accounts without a password. */
export const PASSWORD_CONFIRMATION_INVALID_PASSWORD_MESSAGE =
  'Invalid password';
/** Answer once an IP or the account hit its confirmation rate limit. */
export const PASSWORD_CONFIRMATION_RATE_LIMITED_MESSAGE =
  'Too many password confirmation attempts';

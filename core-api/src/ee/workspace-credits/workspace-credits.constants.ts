// No imports: `database-config.spec.ts` reads this file when `ee/` is present

export const WORKSPACE_CREDITS_QUEUE = 'workspace-credits';
export const WORKSPACE_CREDITS_JOB = 'apply-pending';

/**
 * Jobs posting at once per instance, each holding one connection; part of the
 * pool inequality in `database-config.spec.ts`.
 */
export const WORKSPACE_CREDITS_CONCURRENCY = 1;

/** Pending requests posted per batch. */
export const CREDIT_APPLY_BATCH = 200;
/** A request that would take the live credits of a workspace past this is refused. */
export const MAX_CREDIT_BALANCE = 2_000_000_000;
/** The width of the column. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/** Workspaces a cron reads at a time. */
export const CREDIT_CRON_BATCH = 500;
/** A request this old has lost its job and is published again. */
export const REPUBLISH_AFTER_SECONDS = 60;
/** Reconciliation reports requests still pending after this long. */
export const STALE_PENDING_MINUTES = 15;
/** More plan grants live at once suggests an anchor that keeps changing. */
export const MAX_LIVE_PLAN_GRANTS = 3;
/** Ids listed per reconciliation check. */
export const RECONCILE_REPORT_LIMIT = 100;

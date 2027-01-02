# ee/workspace-credits module

The metered implementation of `WORKSPACE_CREDITS_PORT`, used in control plane mode. The core side (port, types, routes, CE default) is `src/modules/workspace-credits`.

## Layout

- `workspace-credits.binding.ts`: picks `WorkspaceCreditsService` or the CE default from `CONTROL_PLANE_MODE`; `ee-registration.ts` hands it to the core.
- `workspace-credits.service.ts`: the port; `debit`, `revokeGrant`, `setAllowance` and the reads, the rest delegated.
- `credit-ledger.service.ts`: the account lock, `settle` and every write to grants and allocations.
- `credit-outbox.service.ts`: `requestGrant` / `requestRefund`.
- `credit-applier.service.ts`: posts `pending` rows; also the `PendingPoster` of a short debit.
- `credit-history.service.ts`, `credit-cursor.ts`: `listTransactions` / `getTransaction`.
- `workspace-credits.queue.ts`, `.processor.ts`: the BullMQ queue and worker.
- `workspace-credits.crons.ts`: the three safety nets.
- `domain/`: pure rules (periods, grant windows, debit and refund allocation).
- `entities/`: the `ee_workspace_credit*` tables.

## The books

- `ee_workspace_credits`: one account per metered workspace (`monthlyAllowance`, anchor, current period). `monthlyAllowance` null: not metered.
- `ee_workspace_credit_grants`: a lot of credits with `remaining` and a window `[startsAt, expiresAt)`, category `plan` or `bonus`.
- `ee_workspace_credit_transactions`: the history (`grant`, `debit`, `refund`, `expire`, `revoke`), `pending` -> `posted` or `rejected`, unique `(workspaceId, idempotencyKey)`.
- `ee_workspace_credit_allocations`: what each posted transaction moved in each grant.
- **B1**: `remaining` of a grant = sum of its allocations. **B2**: `amount` of a posted transaction = sum of its allocations; other transactions have none.
- The balance is the sum of `remaining` of the usable grants, plus the allowance of a period that is due but not opened. Reads never write.
- Live credits never pass `MAX_CREDIT_BALANCE`: a request that would is rejected, a plan grant is cut to what fits (skipped at 0, logged).
- `setAllowance` settles under the old allowance first, so a new one starts with the next period; with `includeDuePeriod` a period that is due but not opened takes the new one.
- `seq` orders rows and keys the paging cursor; it never leaves this folder.
- Idempotency keys: the module uses `plan:`, `expire:`, `revoke:`; admin routes prefix `admin:`. Producers use their own prefix.

## Lock rules

1. Lock the account row (`FOR NO KEY UPDATE`, `CreditLedgerService.lock`) before changing any grant or allocation.
2. One transaction locks one workspace's account.
3. Recording a request never locks the account.
4. Compare times with the `now` returned by `lock` (database clock, read after the lock), never `new Date()`.

Under the lock, run `settle` first: empty expired and revoked grants, then open the current period. A refund into a closed grant is followed by `closeGrants` in the same transaction.

## Flows

- **Debit** (synchronous): savepoint in the caller's transaction; lock, idempotency check, settle, allocate (earliest expiry first, `bonus` before `plan`). When short, `postPending` posts everything waiting and it tries again; still short throws `InsufficientCreditsError` and leaves nothing. It emits no event.
- **Grant / refund** (outbox): the caller writes a `pending` row in its own transaction, then calls `publish` (or `applyNow`, which waits for the lock) after the commit. `applyPending` posts up to 200 rows per transaction by `seq` until none is left; the queue uses `NOWAIT` and retries.
- A request the books cannot take becomes `rejected` (`not-metered`, `expired-before-posting`, `balance-limit`, `invalid-source`, `exceeds-debit`); it never throws.
- A repeated idempotency key returns the first row. Only what the caller fixed is compared: a defaulted `startsAt` and an `expiresInDays` expiry may differ in instant, not in length. Anything else is `InvalidInputError`.
- Refunds name a posted debit of the same workspace and go back to the grants it took from, latest expiry first, never more than was taken.
- Queue `workspace-credits`: one job per workspace, deduplicated with `keepLastIfActive`, so a request committed while the job runs gets a follow-up job. Queue and worker exist only in control plane mode.
- `workspace.credits.changed` (`{ workspaceId }`) is emitted after the commit that posted or rejected requests.

## Crons

All return at once outside control plane mode, then take a `@Lock`.

| Method | When | Does |
|---|---|---|
| `republishPending` | every minute | publishes workspaces with requests pending over 60 s |
| `sweep` | hourly | settles workspaces with expired credits or a period that is over, one transaction each, `NOWAIT` |
| `reconcile` | nightly | logs (`logger.error`, ids only) B1 and B2 breaks in open grants and in books changed in the last 2 days (windows overlap, read a page at a time), requests pending over 15 minutes, over three live plan grants; repairs nothing |

## How to add a producer

A producer is core code that spends or gives credits. Inject `WORKSPACE_CREDITS_PORT`; never import `ee/`.

```ts
const refund = await this.dataSource.transaction(async (manager) => {
  // ...your own rows...
  return this.credits.requestRefund(manager, {
    workspaceId,
    sourceTransactionId, // the debit
    amount,
    idempotencyKey: `job:${job.id}:refund`, // the same on every retry
    reason: 'job failed',
    actorId: null,
  });
});
if (refund) this.credits.publish(workspaceId); // after the commit only
```

- `null` / `{ metered: false }` means the workspace is not metered: carry on without credits.
- Charge with `debit(manager, ...)` in the transaction that creates the work, so both commit or neither does; emit your own events after it.
- Never call `applyNow`, `revokeGrant` or a second workspace's `debit` inside a transaction that already debited: it deadlocks.
- A new producer needs no change here.

## Testing

Unit specs here. E2E on real Postgres and Redis: `test/workspace-credits.e2e-spec.ts`, `-queue`, `-queue-ce`; `test/helpers/credits.ts` turns the mode on and must be the first import.

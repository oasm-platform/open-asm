# event-bridge module

The event bus. Domain events are written as CloudEvents to one Redis Stream (`EVENT_BUS_STREAM = 'oasm:events'`) and read back by one consumer group per lane (`EventBusGroup`). The audit trail, in-app notifications, outbound integrations, project scope/triggers and issue automation are all lanes over this stream. `@Global()`, registered in `app.module.ts` (not `combine.module.ts`).

## Layout

- `publishing/`: `EventBridgeService` (`publish`, `publishSafely`), the `@PublishEvent` decorator, the global `EventPublishInterceptor`, `redactSecrets`.
- `contracts/`: `EVENT_CATALOG` (the only place an event is declared), `EventEnvelopeData` / `ConsumedEvent`, payload types in `event-payloads.ts` (`readPayload`).
- `routing/`: `EVENT_POLICY` (`persist`, `severity` per event) and `SUBSCRIPTIONS` (domains per lane).
- `transport/stream-codec.ts`: `toStreamFields`, `readEvent`, `parseData`. The one place that knows the entry layout.
- `consuming/`: `StreamConsumer` (loop, retry, DLQ, lock), `EventConsumersService` (discovers the lanes, one consumer per lane), the `@EventLane()` decorator, `EventSink` interface, Redis idempotency helpers.
- `sinks/<lane>/`: the lanes of the bus itself (audit, projection, notifications). `sinks/notifications/notification-config.service.ts` (`NotificationConfigService.getNotificationConfigs`) resolves each user's per-type notification choices from `users.settings`. `sinks/shared/run-steps.ts` holds wording shared by notifications and the integrations lane.
- Domain lanes live in their modules: `integrations/event-lane/` (`IntegrationsSink`, message drafts, outbound envelope), `projects/event-lane/projects.sink.ts`, `issues/event-lane/issues.sink.ts`.

## Public surface

- Exports `EventBridgeService`, `EVENT_CATALOG_TOKEN`, `NotificationsSink` (used by `NotificationsService`) and `NotificationConfigService`. No HTTP routes: the notification settings routes live in `modules/notification-settings`.
- `EventPublishInterceptor` is registered here as `APP_INTERCEPTOR`, so `@PublishEvent(EVENT_CATALOG.<path>, config)` works on any controller handler in the app.
- Lanes: every provider marked `@EventLane()`, in any module. `EventConsumersService.onApplicationBootstrap` finds them with Nest's `DiscoveryService` and refuses to boot unless each `EventBusGroup` has exactly one. `SINKS` in `event-bridge.module.ts` lists only the three this module registers.

| Group | Domains | Handles | Effect | Idempotency |
|---|---|---|---|---|
| `audit` | `*` | `isPersisted(name)` | insert `audit_events` | `orIgnore` on unique `eventId`; exclusive Redis lock `EVENT_BUS_AUDIT_LOCK_KEY` |
| `projection` | 7 domains | nothing (`accepts` returns false) | placeholder for future read models | n/a |
| `notifications` | 8 domains | keys of `NOTIFICATION_RULES` | `notifications` rows + pub/sub `notification:<userId>` | `claimEventOnce` per `<eventId>:<type>` |
| `integrations` (integrations module) | 6 domains | `isPushable` | connectors of TICKETING / NOTIFICATION integrations | `claimEventOnce(eventId)`; `eventId` is sent to receivers |
| `projects` (projects module) | asset, project, vulnerability | `asset.discovered`, `project.assets.added`, `project.run.completed`, `vulnerability.detected` | `ProjectsService.addDiscoveredAssets` / `ProjectTriggersService.onTriggerEvent` | trigger events: `wasEventHandled` then `markEventHandled` after the work |
| `issues` (issues module) | vulnerability | `vulnerability.detected`, `.resurfaced`, `.fixed` | `IssueAutomationService.onVulnerabilityEvent` | same check-then-mark |

- Redis keys: stream `oasm:events` (`MAXLEN` 100k, 7-day `EXPIRE` refreshed on every write), DLQ `oasm:events:dlq:<workspaceId>`, markers `event-bus:handled:<group>:<key>` (7 days).

## Invariants

- **Only catalog names travel.** `publish` logs and returns null for a name not in `EVENT_CATALOG`; consumers ack unknown types. A new event needs a catalog leaf **and** an `EVENT_POLICY` entry (`Record<EventName, …>` fails the build without it), and `event-catalog.spec.ts` asserts the leaf count.
- **Every entry needs `data.workspaceId` and `data.outcome`.** `parseData` drops anything else, so every lane acks it unread and `/events/stream` does not forward it. The interceptor fills both. Direct `publish` / `publishSafely` callers must set `outcome` themselves (usually `AuditOutcome.Success`) and an `actor` (`AuditActorType.System` for background work).
- **Redaction happens only in the interceptor** (and again in `AuditSink`). `EventBridgeService.publish` does not redact, so direct callers must keep secrets out of `payload` / `metadata`. `redactSecrets` drops any key whose name matches `secret|token|password|credential|api.?key|…` and masks any value containing an `oasm_<12>_<43>` API key token, so event metadata must not use `apiKey*` names (the interceptor writes `keyId` / `keyPublicId`).
- Interceptor rules: the actor comes from `request.apiKey` (set by `AuthGuard`) or the session user; no principal and no session user → no event. For an API key request `actor` is `{ type: api_key, id: <owner user id>, name: "<user> (API key <key name>)" }` and `metadata.keyId` / `metadata.keyPublicId` identify the key (name and metadata come from `common/utils/api-key-actor.util.ts`, the same helper the audit row uses). The raw `x-oasm-api-key` / `Authorization` headers are never read. No workspace (request `workspaceId` or `config.workspaceId(result)`) → skipped, never a sentinel. A throwing extractor skips the publish. A failed handler still publishes, with `outcome: failure` and the route `:id` as `resourceId`. `persist: true` events are awaited with `publish`, the rest use `publishSafely`. The response is never changed by the event path. `PublishEventConfig.fanOut(result)` is for a handler that acts on several resources (the API key bulk calls): one event is published per item it returns, in order, each item taking the place of the result for every other extractor (`resourceId`, `metadata`, `changes`, `payload`, `subject`), all carrying the request's actor, ip, user agent and request id; no items publishes nothing, a failed request publishes ONE failure event (`fanOut` is not consulted, extractors get `undefined`), a throwing `fanOut` skips the publish, and a throwing extractor skips only its own item.
- Delivery is at-least-once. A sink that throws leaves the entry pending; `XAUTOCLAIM` redelivers it after `EVENT_BUS_CLAIM_MIN_IDLE_MS` (30 s); after `EVENT_BUS_MAX_ATTEMPTS` (5) it goes to the workspace DLQ and is acked. A permanently bad event must make the sink return, not throw. Every sink must be idempotent.
- A group is created from `0` at boot and recreated from `0` on `NOGROUP` (stream evicted or expired), so a new lane replays the whole retained stream.
- Only `audit` is exclusive. Every other lane runs on every replica.
- `notifications` must never subscribe to the `notification` domain (it would consume its own output).
- `vulnerability.potential.detected` and `vulnerability.kev.added` (from `cve-matching`) become one notification per event with totals. Potential findings never publish `vulnerability.detected`, so issue rules ignore them.
- In-app opt-outs are applied in `NotificationsSink.deliver`, before anything is written, so they cover the lane and the direct path alike. A recipient whose type is off gets no `notification_recipients` row and no push; with nobody left (or only unknown ids) no `notifications` row is saved either. Only an explicit `false` in `users.settings.notifications.<type>.inApp` disables: anything missing, null or malformed means enabled. Read it through `NotificationConfigService`, never from the column.
- No lane subscribes to the `agent` domain: `agent.http_requests.recorded`, `agent.exploration.updated` and `agent.operator.question` (none persisted) exist only for `/events/stream`, which sends them to the conversation owner alone (`OWNER_ONLY_EVENTS` in the events module). The catalog has 132 leaves (including `target.assets_imported`).

## Coupling

- Imports `ServicesModule` (Redis, `RedisLockService`) and `DiscoveryModule`, and no domain module; registers `AuditEvent`, `Notification`, `NotificationRecipient`, `User` and writes `audit_events`, `notifications`, `notification_recipients` directly.
- The integrations, projects and issues lanes are providers of `IntegrationsModule`, `ProjectsModule` and `IssuesModule`. They import from this module (`EventSink`, idempotency, contracts, `SUBSCRIPTIONS`), never the other way round. A new domain lane is an `@EventLane()` provider in its own module plus its `EventBusGroup` and `SUBSCRIPTIONS` entry.
- The events module imports `NOTIFICATION_CHANNEL_PREFIX` and `parseData`; the notifications module injects `NotificationsSink.deliver`.
- Over a dozen services publish directly (projects, vulnerabilities, data-adapter, workers, issues, comments, agents tools, …) and over a dozen controllers use `@PublishEvent`. Grep `publishSafely(` and `@PublishEvent` before changing an envelope field.
- The persisted names mirror the audit module's action catalog; `event-catalog.spec.ts` asserts parity. Some audit rows bypass the bus entirely: `AuditService` writes them inside the caller's transaction (workspace delete, member removal/permissions, permission groups, `audit.exported`). Do not also decorate those handlers, or the action gets two rows.
- In-process `EventEmitter2` events (`EventTriggerType.WORKFLOW_END`, `project.deleting`, target events for `TriggerWorkflowService`) are a separate mechanism and never reach the stream.

## Gotchas

- Counts in the header comments of `event-catalog.ts` and `event-policy.ts` (86, 85, 47, 35) and the `connectors/event.ts` / `event.spec.ts` file names they mention are stale. Trust the spec.
- `@PublishEvent` only works on HTTP controller handlers: the interceptor reads the request. On a service method it does nothing. `PublishEventConfig.actor` is never read; the actor always comes from the request.
- A delete handler whose result has no id needs `resourceIdFromRoute: true`, or the success event has no `resourceId`.
- `NotificationsSink` looks up the enabled recipients BEFORE `claimEventOnce`, so a failed lookup is retried instead of losing the notification.
- `IntegrationsSink` claims the event before pushing, and a failing endpoint is only logged. Integration delivery is best-effort and is not retried.
- `ProjectionSink` must stay registered even though it does nothing: reading a group that does not exist is an error.

## Testing

Specs sit next to the code (`publishing/`, `consuming/`, `routing/`, `contracts/`, most sinks). `event-bridge.module.boot.spec.ts` checks that every lane class is marked `@EventLane()` and covers each `EventBusGroup` once, and that the module imports no domain module. `consuming/event-consumers.service.spec.ts` covers discovery across modules and the boot failures (missing or duplicated lane). `consuming/stream-consumer.spec.ts` covers ack, retry and DLQ with a stub sink. There are no specs for `ProjectionSink`, `IntegrationsSink` itself or `stream-codec.ts`.

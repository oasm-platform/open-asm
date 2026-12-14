# events module

`GET /events/stream`: the single Server-Sent Events connection the console keeps open. It merges the caller's notification pushes and user pushes with allowlisted event-bus events of one workspace. Registered in `combine.module.ts`. No entities, no exports.

## Layout

- `events.controller.ts`: the route and the workspace resolution.
- `events.service.ts`: per-replica fan-out (`EventsService.stream`), heartbeat, Redis read loop and pattern subscription.
- `client-events.ts`: `CLIENT_EVENTS` allowlist, `OWNER_ONLY_EVENTS`, `USER_PUSH_EVENTS`, the `ClientEvent` shape, `isClientEvent`, `toUserPushEvent`, `NOTIFICATION_CREATED`.

## Public surface

| Route | Permission |
|---|---|
| `GET events/stream` (`@Sse`) | authenticated only (`AuthGuard`); no `@WorkspaceAccess`, membership is checked by hand |

- The workspace comes from the `X-Workspace-Id` header **only**, never the `wid` cookie (the cookie is shared by all tabs). No header gives a notifications-only stream. A non-UUID gives 400; a non-member gets 403 (the `NotFoundException` from `getMembershipWithPermissions` is rewritten so workspace existence does not leak).
- Each message is an unnamed SSE event whose data is a `ClientEvent` `{ id, type, time, resourceType, resourceId, joinKeyId? }`. A named `ping` event goes out every `HEARTBEAT_MS` (25 s).

## Invariants

- **Allowlist, not denylist.** Only `notification.*`, `worker.*`, `target.*`, `workflow.*` reach browsers. The stream also carries API key rotations, permission changes and audit exports, so a new catalog event is private until someone adds it to `CLIENT_EVENTS`. The one exception is `OWNER_ONLY_EVENTS` (below): sent without an allowlist entry, but only to the actor's own connection.
- **Ids only, never payloads.** A client gets name, ids and time and refetches through REST, which applies permissions. The only metadata passed through is `metadata.joinKeyId` on `worker.joined`. Do not add `payload`, `changes`, actor or IP fields.
- Workspace events are matched on `data.workspaceId`, decoded with the bridge's own `parseData`, so an entry missing `workspaceId` or `outcome` is not forwarded.
- Membership is the only check for `CLIENT_EVENTS`: any member, whatever their permissions, sees the ids/types of allowlisted events of that workspace.
- **Owner-only events.** A name in `OWNER_ONLY_EVENTS` (today `agent.http_requests.recorded` from agents ingest, `agent.exploration.updated` from `ExplorationUpdateNotifier` and `agent.operator.question` from `OperatorQuestionsService`, both agents) goes only to connections registered under `${workspaceId}:${userId}` (`owners`, joined in `stream()` only with a workspace header) whose user equals `data.actor.id` and whose workspace equals `data.workspaceId`; no `actor.id` means it is dropped. It is checked before `CLIENT_EVENTS`, needs no allowlist entry and is never broadcast even if its domain gets allowlisted. Still ids only (no actor, no metadata). Conversations are private, so another member must not even see the id.
- The bus is read with ONE plain `XREAD` loop per replica (connection name `events:live`), never a consumer group, because the SSE client may be connected to any replica. The loop runs only while at least one workspace connection is open and starts at `XLAST`: no backlog, no replay of what was missed while disconnected.
- Notifications use ONE `PSUBSCRIBE notification:*` per replica, routed in memory by user id; the push becomes `type: notification.created`, `resourceType: 'notification'`, `resourceId = notificationId`. A failed subscribe is forgotten and retried on the next connection.
- **User pushes** (`events:user:<userId>`, `USER_EVENT_CHANNEL_PREFIX`) carry events that have no workspace and so cannot use the bus: today `worker.joined` / `worker.rejoined` of a global worker, sent by `WorkersService.notifyJoinKeyCreator` to the admin who issued the join key. ONE `PSUBSCRIBE events:user:*` per replica, same retry rule, routed by user id, delivered with or without a workspace header. `toUserPushEvent` forwards only names in `USER_PUSH_EVENTS` and only the string `ClientEvent` fields (`id`, `type`, `time`, `resourceType`, `resourceId`, `joinKeyId`).

## Coupling

- Uses the global `WorkspacesService.getMembershipWithPermissions` and `RedisService` (`xlast`, `xread`, `psubscribe`); the module imports nothing.
- The user-push format is shared with its only publisher, `WorkersService.notifyJoinKeyCreator` (workers module); the channel prefix is `USER_EVENT_CHANNEL_PREFIX` in `common/constants/app.constants.ts`.
- Imports `NOTIFICATION_CHANNEL_PREFIX` from `event-bridge/sinks/notifications/notifications.sink.ts` (the publisher is `NotificationsSink.deliver`) and `parseData` from `event-bridge/transport/stream-codec.ts`. A change to either side's format breaks this stream.
- `workflow.*` covers the `workflow.run.*` events published by jobs-registry.

## Gotchas

- `notification.*` also matches the bridge leaves `notification.sent` / `notification.failed`. Nothing publishes them today; if something starts to, they will reach every member's tab.
- All listener state is in memory per replica; there is nothing to clean up in Redis.
- `agent.http_requests.recorded` adds one bus entry per conversation per worker flush (at most about one per second per running command). If that volume ever matters, throttle it per conversation in agents ingest, server-side.

## Testing

`events.service.spec.ts` (allowlist, ids-only forwarding, owner-only routing, user pushes, single read loop, subscription retry, disconnect), `client-events.spec.ts` (`toUserPushEvent`) and `events.controller.spec.ts`.

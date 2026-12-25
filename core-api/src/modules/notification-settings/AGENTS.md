# notification-settings module

Settings → Notifications: one view over the current user's in-app choices and the workspace's notification integrations. It owns no table.

## Layout

- `notification-settings.controller.ts`: the two routes; turns the request into a `NotificationSettingsCaller`.
- `notification-settings.service.ts`: builds the list and applies one switch. `SETTING_TYPES` is the display order.
- `dto/notification-settings.dto.ts`: request/response DTOs (the console client is generated from them).
- `*.spec.ts`: service and controller unit tests.

## Public surface

| Route | Permission |
|---|---|
| `GET notifications/settings` | workspace membership (`@WorkspaceAccess()`) |
| `PATCH notifications/settings` | workspace membership; with `integrationId` the service also requires `integration.write` |

Neither route carries `@ApiKeyAccess()`: session users only.

Events published (global `EventBridgeService`): `integration.settings.updated` when an integration switch is set, with `changes.<type>.{before,after}`. In-app choices publish nothing.

## Data model

No entities. In-app choices are `users.settings.notifications.<type>.inApp` (read by `NotificationConfigService`, written by `UsersService.setInAppNotification`). Integration switches are `integrations.config.<type>` (written by `IntegrationsService.setNotificationToggle`).

## Invariants

- Both kinds of switch are on unless stored as an explicit `false`.
- A new `NotificationType` must be added to `SETTING_TYPES` and needs an icon at `public/images/notifications/<type in lowercase>.svg` (Lucide, `currentColor`; the console tints it with a CSS mask). The service spec fails otherwise.
- `integrations` is filled only for `INTEGRATION_NOTIFICATION_TYPES`, only for callers holding `integration.read`, oldest first, and exposes `id`, `name`, `appType`, `icon`, `enabled`. **Never expose `config`**: it holds secrets.
- The in-app switch is per user across workspaces; an integration switch applies to the whole workspace.
- The event's actor is a session user. If a route is ever opened to API keys, the actor must become `AuditActorType.ApiKey` (see `EventPublishInterceptor`).
- The event is published with `publishSafely`: the switch is already saved, so a Redis failure does not fail the request.

## Coupling

- Imports `UsersModule` and `IntegrationsModule`; uses the global `EventBridgeModule` for `NotificationConfigService` and `EventBridgeService`. Registered in `combine.module.ts`.
- Imports only `notificationIcon()` (`notifications/notification-icon.ts`) from the notifications module.
- Kept apart from `NotificationsModule` because importing `IntegrationsModule` there would close an import cycle.

## Testing

`task api:test:one SPEC=src/modules/notification-settings/notification-settings.service.spec.ts` (and `.controller.spec.ts`). All collaborators are mocked.

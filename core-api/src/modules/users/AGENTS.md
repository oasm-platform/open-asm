# users module

Small module that seeds the bot user, writes users' notification choices and exposes the `User` repository. The user entity and all account flows belong to `auth` (better-auth). Admin user listing lives in `admin/users`.

## Layout

- `users.service.ts`: `UsersService` with a **public** `usersRepository`. `onModuleInit` creates the bot user (`BOT_ID`, `BOT_NAME` "Cai", `BOT_EMAIL`, `Role.BOT`) when it is missing. `setInAppNotification(userId, type, enabled)` writes `users.settings.notifications.<type>.inApp`.

## Public surface

- No HTTP routes. Exports `UsersService`. Not global: `RootModule` imports `UsersModule` and reads `usersService.usersRepository` directly (the `isInit` check); `NotificationSettingsModule` imports it for `setInAppNotification`.
- The entity is `modules/auth/entities/user.entity.ts`. Other modules register `User` with `TypeOrmModule.forFeature([User])` themselves instead of importing this module.

## Invariants

- The bot user is a system identity for headless agent runs. It has no account row and cannot sign in. `AdminUsersService.getUsers` filters it out.
- `users.settings` (jsonb, nullable, `select: false`) is read through `NotificationConfigService` (event-bridge): only an explicit `false` turns a notification off.
- Write it with **one atomic `UPDATE` using jsonb operations**, as `setInAppNotification` does. Loading, editing and saving the object loses concurrent toggles. Every level may be SQL NULL, JSON null or missing, and other keys must survive. No row updated is a `NotFoundError`.

## Testing

`users.service.spec.ts` covers `setInAppNotification` with a mocked query builder, so the SQL itself is not executed; check a changed expression against Postgres. The bot seeding is not tested.

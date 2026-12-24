# root module

Public, unauthenticated endpoints at the API root: the health check and system metadata for the console boot screen.

## Layout

- `root.controller.ts`: `@Controller()` with no prefix. Every route is `@Public()`.
- `root.service.ts`: `RootService`.
- `dto/root.dto.ts`: `GetMetadataDto`.

## Public surface

| Route | Notes |
|---|---|
| `GET /api/health` | returns `'OK'`. The Docker healthcheck uses it |
| `GET /api/metadata` | `isInit`, system `name`/`logoPath` (signed URL), `allowSignUp`, `ssoProviders` (enabled SSO providers: `providerId`, `name`, `type`, `logoUrl`), `currentVersion` (`APP_VERSION`), `geoIpDatabaseVersion` (month of the DB-IP files, `YYYY-MM`, or null), `storagePresignTtlSeconds`, repo/docs/home URLs |

## Coupling

- Imports `UsersModule` (`usersService.usersRepository`) , `SystemConfigsModule` (`getConfig`, `isSignUpAllowed`) and `SsoProvidersModule` (`listPublic`). It also imports `StorageModule`, and uses `GeoDatabase` (`version`) from the global `ServicesModule`.
- Imported only by `combine.module.ts`. Nothing injects `RootService`.

## Gotchas

- `isInit` (whether an admin exists) uses the TypeORM Redis query cache with id `isInit`. The comment says one year, but `MILLISECONDS_PER_SECOND = 100` makes it about 36 days. Nothing invalidates it after `POST /admin/init`, so a cached `false` stays stale until it expires or the Redis key is cleared.
- `getMetadata` creates the `system_configs` row if it does not exist yet (through `getConfig`).

## Testing

`root.service.spec.ts`.

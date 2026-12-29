# technology module

Read-only technology catalogue: turns a detected technology name into its description, categories and icon URL. No tables, no Redis, no storage, no network.

## Layout

- `technology.service.ts`: `TechnologyService`, all of the logic.
- `dto/technology-detail.dto.ts`: `TechnologyDetailDTO`, `CategoryInfoDTO`.
- `technology.service.spec.ts`: unit tests on a temporary catalogue directory.

## Public surface

- Exports `TechnologyService`. Callers use `enrichTechnologies(names)` (`AssetQueryService`, `AssetGraphService`, `AssetHistoryService`, `StatisticService`), or `cpeNames()` (`TechnologyMappingService` of `cve-matching`): the catalogue's CPE per technology.
- No HTTP routes of its own, events, queues or gRPC. Icons are static files served by `bootstrap/serve-technology-icons.ts` under `TECHNOLOGY_ICONS_PATH` (`/api/static/technologies/`), without authentication.

## Data

- `core-api/resources/webappanalyzer/`, vendored from `oasm-platform/webappanalyzer`: `technologies/*.json`, `categories.json`, `images/icons/*`, `LICENSE`, `SOURCE.json`. Generated: refresh with `task sync:catalogue` (repo root) or the "Sync webappanalyzer" workflow, never by hand.
- Loaded into a `Map` once, at `onModuleInit`. Only displayed fields are kept, not the detection patterns.
- `iconUrl` is relative: `/api/static/technologies/<encoded icon>?v=<source commit>`, so a new catalogue invalidates browser caches.

## Invariants

- A missing or broken catalogue is logged and never stops the boot; every name then gives an empty DTO.
- `enrichTechnologies` accepts bare names and `name:version` strings and returns one DTO per input entry. Callers must accept DTOs without `name`.

## Coupling

- No injected providers. Imported by `AssetsModule`, `StatisticModule` and `CveMatchingModule`, and registered in `combine.module.ts`.
- `console/nginx.conf` proxies `/api/static/` to core-api.

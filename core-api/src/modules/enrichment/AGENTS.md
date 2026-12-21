# enrichment module

Looks values up at outside providers that a platform admin enabled, and merges the answers into one record per value. Generic over the kind of value (the *target*): CVE ids today; IP addresses, domains and others can be added without touching the core or the admin page. Read-only: nothing is stored in Postgres, answers are cached in Redis.

## Layout

- `enrichment.module.ts`: `EnrichmentModule`. Registers every target (`TARGETS`) and provider (`PROVIDERS`) and collects them under the `ENRICHMENT_TARGETS` / `ENRICHMENT_PROVIDERS` tokens. Imports `SystemConfigsModule`, exports `EnrichmentService`. No controllers.
- `enrichment.types.ts`: the two contracts, `EnrichmentProvider` (id, target, name, description, homepage, `defaultEnabled`, optional `credential`, `pageUrl`, `fetch`) and `EnrichmentTargetDefinition` (`normalize`, `merge`, `sampleValue`, `maxValuesPerLookup`), plus `EnrichmentLookup`, `getJson`, `EnrichmentHttpError`, `toSourceResult`.
- `enrichment.registry.ts`: `EnrichmentRegistry`, lookups by target and provider id. Throws at startup on a duplicate provider id or a provider of an unregistered target.
- `enrichment.service.ts`: `EnrichmentService`: `enrich(target, values, {refresh})`, `testProvider`, and the admin side `catalog`, `updateTarget`, `setCredential`.
- `enrichment-settings.ts`: where the settings live and how they resolve (`resolveTargetSettings`, `resolveProviders`, `storedCredential`), including the fallback to the first release's `cveEnrichment` section.
- `dto/enrichment.dto.ts`: generic DTOs: `EnrichmentSourceResultDto`, `EnrichmentLookupStatus`, the admin catalog (`EnrichmentCatalogDto` → `EnrichmentTargetDto` → `EnrichmentProviderDto`), `UpdateEnrichmentTargetDto`, `SetEnrichmentCredentialDto`, the test DTOs, `GetEnrichmentQueryDto`.
- `targets/cve/`: the CVE target. `cve.target.ts` (`CveEnrichmentTarget`, `normalizeCveId(s)`, `cveIdsOfFinding`), `cve-merge.ts` (`mergeCveRecord`, the priority merge), `dto/cve-enrichment.dto.ts` (`CveEnrichmentResponseDto`, `CveRecordDto`, `CveDetailsDto`, `CVE_ID_PATTERN`), `providers/` (one `@Injectable()` per `CveSourceId`: `cve-org`, `cisa-kev`, `first-epss`, `nvd`, `github-advisory`, `osv`, `circl`; `cve5-record.parser.ts` shared by CVE.org and CIRCL; `parse-utils.ts`; `CVE_LIST_CAPS`).

## Public surface

No routes here. Callers:

| Route | Where | Permission |
|---|---|---|
| `GET /vulnerabilities/:id/cve-enrichment?refresh=` | `VulnerabilitiesController` → `enrich(CVE, cveIdsOfFinding(finding))` | `vulnerability.read`, API keys allowed |
| `GET /admin/enrichment` | `AdminEnrichmentController` → `catalog` | `@Admin()` |
| `PATCH /admin/enrichment/:target` | → `updateTarget` | `@Admin()` |
| `PUT /admin/enrichment/credentials/:provider` | → `setCredential` (`null` removes) | `@Admin()` |
| `POST /admin/enrichment/:target/providers/:provider/test` | → `testProvider` | `@Admin()` |

The console's admin page is built from `GET /admin/enrichment` alone. No events, queues or gRPC.

## Data model

None in Postgres. In `system_configs.settings` (written through `SystemConfigsService.updateSections`, which merges one level deep, so each target and each credential is saved on its own):

- `enrichment.<target>`: `{ enabled, cacheHours, providers: [{ id, enabled }] }`, providers in priority order. Missing: the target is off with every provider in its default state.
- `enrichmentCredentials.<providerId>`: API key or token, `encrypt()`ed with the KEK; `null` once removed. Listed in `SECRET_COLUMNS` (every key of the section).
- `cveEnrichment`: the first (CVE-only) release's section. Read for the CVE target while `enrichment.cve` is missing, and for the NVD and GitHub credentials while `enrichmentCredentials` has no entry for them. Never written. Its secrets stay in `SECRET_COLUMNS`.

All three sections are left out of `GET /admin/system-configs/settings`.

Redis (`RedisService.cacheClient`):

- `enrichment:v1:<target>:<providerId>:<value>`: one provider's `EnrichmentLookup` (status, name, url, fetchedAt, data). TTL the target's `cacheHours` for `ok` and `not_found`, 5 minutes for `error`.
- `cve-enrichment:kev:catalog`: hash CVE id → KEV entry JSON, the whole CISA feed. Rebuilt in a temporary hash and swapped in with `RENAME`. `cve-enrichment:kev:loaded-at` (TTL 12 h) marks it fresh.

## Invariants

- Only values the target's `normalize` accepts reach a provider (for CVE: `CVE_ID_PATTERN`, upper-cased). A new target must validate as strictly: the value is put into outside URLs.
- `enrich` returns `{ enabled: false, records: [] }` while the target is off and makes no outbound call. `testProvider` works while the target or provider is off and never reads or writes the cache.
- The saved provider list is normalized on read and on save: unknown and repeated ids are dropped, providers it lacks are appended in their `defaultEnabled` state. A provider added in a later release therefore needs no migration.
- A provider resolves `null` for "no record" and throws for anything else, so failures are cached for 5 minutes only. NVD is the exception to "404 = no record": it answers an unknown CVE with 200 and no results and a bad API key with 404, which the NVD provider reports as an error.
- Credentials are decrypted only in `EnrichmentService` and handed to `fetch` as `ctx.credential`. One that no longer decrypts is skipped with a warning (the provider then runs without). Credential values never leave the API.
- CVE merge: the admin's order is the priority. Single-value fields come from the first provider that has them; `kev`, `epss`, `ssvc` are merged key by key; `cvss` and the lists are combined in order and de-duplicated; `affected` comes from one provider only. `fieldSources` names the provider of each single-value field. At most 20 CVEs per call, 4 at a time; every list in an answer is capped (`CVE_LIST_CAPS`).

## Adding a target or provider

- Provider for an existing target: a class implementing `EnrichmentProvider` (for CVE: `CveSourceProvider`, plus a `CveSourceId` value), listed in `PROVIDERS` in `enrichment.module.ts`. Its position there is its default priority. Optionally an `admin.enrichment.provider.<id>` description (and `admin.enrichment.providerKey.<id>` for its key field) in every language; without it the console shows the English `description`.
- New target: an `EnrichmentTarget` value, a class implementing `EnrichmentTargetDefinition` in `targets/<name>/`, listed in `TARGETS`, its providers, and `admin.enrichment.target.<id>.*` texts (`title`, `description`, `enable`, `providersHint`, `testHint`, `testNotFound`; each falls back to a generic text). The admin page needs no change. Showing the records to users (a panel on an asset, say) needs its own route and component, like `GET /vulnerabilities/:id/cve-enrichment`.

## Coupling

- Imports `SystemConfigsModule` (`getSettings`, `updateSections`). Imported by `VulnerabilitiesModule` and `AdminEnrichmentModule`. `EnrichmentTarget` and `CveSourceId` live in `common/enums/enum.ts`.
- Uses the global `RedisService`.

## Gotchas

- Outbound calls use the global `fetch` with a 20 s timeout (NVD regularly takes over 10 s). Behind an HTTP proxy, Node only uses `HTTPS_PROXY` when `NODE_USE_ENV_PROXY=1` is set.
- GitHub's advisory API without a token allows 60 requests per hour per IP; NVD without a key 5 per 30 s. Both show up as `status: error` with a "rate limited or needs an API key" message.

## Testing

`enrichment.service.spec.ts` (cache, refresh, errors, disabled, caps, the legacy section, the admin side, and a fake second target to keep the core generic), `enrichment-settings.spec.ts`, `targets/cve/cve.target.spec.ts`, `targets/cve/cve-merge.spec.ts`, `targets/cve/providers/providers.spec.ts` (every parser, against trimmed live responses). All network and Redis access is stubbed.

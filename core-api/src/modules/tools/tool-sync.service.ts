import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { In, Repository } from 'typeorm';
import { Lock } from '@/services/redis/lock.decorator';
import { ToolCategory, WorkerType } from '@/common/enums/enum';
import { JobPriority } from '@/common/enums/enum';
import { Tool } from './entities/tools.entity';
import { WorkspaceTool } from './entities/workspace-tools.entity';
import { StorageService } from '../storage/storage.service';
import { DataSource } from 'typeorm';
import { parseManifestCategories, sameCategories } from './tool-categories';
import { builtInTools } from './tools-provider/built-in-tools';
import { installPreinstalledTools } from './preinstalled-tools';

/**
 * Built-ins that now ship as preinstalled connectors under the same slug.
 * Their rows are converted by the connector sync; until a manifest provides
 * the entry, the orphan cleanup must not delete them (cascades to their jobs).
 */
const FORMER_BUILT_IN_TOOLS = ['subfinder', 'httpx', 'naabu', 'screenshot'];

/**
 * SQL stand-in for `isIP(value) === 6` (step-inputs.ts `webUrl`): only hex
 * digits, colons and dots (an optional `%zone`), and at least two colons, so
 * a stored `1.2.3.4:8080` or `cafe.de:8443` is not taken for IPv6. Every
 * pattern must match. Plain POSIX syntax that JS reads the same way, so the
 * spec checks it against `isIP` directly.
 */
export const IPV6_LITERAL_PATTERNS = [
  '^[0-9A-Fa-f:.]+(%[0-9A-Za-z._~-]+)?$',
  ':.*:',
] as const;

/** `a."value"` as a URL host: an IPv6 literal bracketed. */
const WEB_URL_HOST_SQL = `CASE WHEN ${IPV6_LITERAL_PATTERNS.map((p) => `a."value" ~ '${p}'`).join(' AND ')}
                         THEN '[' || a."value" || ']' ELSE a."value" END`;

/** The manifest fields an existing tool row is overridden with. */
type ConnectorOverride = {
  insert: Pick<
    Tool,
    | 'name'
    | 'isOfficialSupport'
    | 'description'
    | 'categories'
    | 'version'
    | 'logoUrl'
    | 'priority'
  >;
  logoBase64?: string;
};

/**
 * Handles all startup synchronization of tool data:
 * - Built-in tools upsert & orphan cleanup
 * - Connector tools sync from manifest.json
 * - Legacy PROVIDER tool cleanup
 *
 * Extracted from ToolsService to isolate the init-heavy sync logic.
 * Registered as provider (not exported) — only invoked via OnModuleInit.
 */
@Injectable()
export class ToolSyncService implements OnModuleInit {
  private readonly logger = new Logger(ToolSyncService.name);

  constructor(
    @InjectRepository(Tool)
    private readonly toolsRepository: Repository<Tool>,

    @InjectRepository(WorkspaceTool)
    private readonly workspaceToolRepository: Repository<WorkspaceTool>,

    private readonly storageService: StorageService,

    private readonly dataSource: DataSource,
  ) {}

  async onModuleInit() {
    try {
      await this.syncAll();
    } catch {
      // Startup sync is best-effort; failures must not block module init.
    }
  }

  private async syncAll() {
    // Column-only type for insert (strips relation properties from Tool)
    type ToolInsert = Omit<
      Tool,
      | 'workspaceTools'
      | 'jobs'
      | 'vulnerabilities'
      | 'assetTags'
      | 'provider'
      | 'workers'
      | 'parser'
      | 'isInstalled'
      | 'availableWorkersCount'
    >;

    // Convert builtInTools to Tool entities
    const builtInToolsToInsert = builtInTools.map(
      (tool): ToolInsert => ({
        ...tool,
        id: randomUUID(),
        isBuiltIn: true,
        isOfficialSupport: true,
        type: WorkerType.BUILT_IN,
      }),
    );

    // Insert built-in tools — unique is now (name) only, so we handle
    // upsert manually to avoid overwriting an existing CONNECTOR with same name.
    // Connector data has priority, so we only create/update BUILT_IN rows.
    const existingForBuiltIn =
      builtInTools.length > 0
        ? await this.toolsRepository.find({
            where: { name: In(builtInTools.map((t) => t.name)) },
          })
        : [];
    const existingBuiltInMap = new Map<string, Tool>();
    for (const t of existingForBuiltIn) {
      if (t.name) existingBuiltInMap.set(t.name, t);
    }
    const builtInToUpsert: ToolInsert[] = [];
    for (const tool of builtInToolsToInsert) {
      const existing = existingBuiltInMap.get(tool.name);
      if (!existing) {
        builtInToUpsert.push(tool);
        continue;
      }
      // Only update if existing is still BUILT_IN; do not overwrite a CONNECTOR
      if (existing.type !== WorkerType.BUILT_IN) continue;
      const needsUpdate =
        existing.description !== tool.description ||
        existing.logoUrl !== tool.logoUrl ||
        existing.version !== tool.version ||
        existing.priority !== tool.priority ||
        !sameCategories(existing.categories, tool.categories);
      if (needsUpdate) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
        builtInToUpsert.push({ ...tool, id: existing.id! } as ToolInsert);
      }
    }
    if (builtInToUpsert.length > 0) {
      await this.toolsRepository
        .createQueryBuilder()
        .insert()
        .orUpdate({
          conflict_target: ['name'],
          overwrite: ['description', 'logoUrl', 'version', 'priority', 'categories', 'type', 'isBuiltIn', 'isOfficialSupport'],
        })
        .values(builtInToUpsert)
        .execute();
    }

    // Sync connector tools from manifest.json (logo stored as path, upload base64 after commit)
    // This also handles legacy PROVIDER → CONNECTOR takeover and orphan cleanup.
    // With unique(name), connector data overrides any existing tool with same slug.
    // Runs BEFORE the built-in orphan cleanup: a built-in that became a
    // connector (same slug) is converted in place, keeping its id, so its jobs
    // and pipeline steps survive; the cleanup then only sees true orphans.
    const manifestSlugs = await this.syncConnectorTools();

    // A skipped sync (lock held elsewhere, unreadable manifest) has not
    // converted the former built-ins yet, so deleting them now would cascade
    // to their jobs and findings.
    if (!manifestSlugs) return;

    // Remove built-in tools no longer declared — wrapped in distributed
    // lock so only one replica runs cleanup across a multi-instance cluster.
    await this.removeOrphanBuiltInTools(manifestSlugs);
  }

  /**
   * Sync connector tools from resources/connectors/manifest.json.
   * - logoUrl is stored as path /connectors/<slug>.png (not base64)
   * - Uploads base64 logos to StorageService (bucket: system) ensuring files exist when used
   *
   * Resolves every manifest slug (including skipped entries), or undefined
   * when the sync did not run or could not read the manifest.
   */
  private async syncConnectorTools(): Promise<string[] | undefined> {
    // Single-writer invariant: manifest read → dedup → override → upsert →
    // orphan cleanup runs under one distributed lock so concurrent replicas of
    // the API cannot interleave reads and writes of the tools table.
    // @Lock releases the lock as soon as the sync completes, so the TTL
    // (120s) only matters if a replica dies mid-sync — generous headroom for
    // manifest fetch, logo uploads and the inner locks.
    return this.syncConnectorToolsLocked();
  }

  /**
   * Locked body of syncConnectorTools. Resolves undefined, without syncing,
   * while another replica holds the 'connector-sync' lock or when the
   * manifest is missing or malformed.
   */
  @Lock('connector-sync', { ttl: 120_000 })
  private async syncConnectorToolsLocked(): Promise<string[] | undefined> {
    const manifestPath = path.resolve(
      process.cwd(),
      'resources',
      'connectors',
      'manifest.json',
    );

    let raw: string;
    try {
      raw = await fs.readFile(manifestPath, 'utf-8');
    } catch {
      return undefined;
    }

    let manifest: { connectors?: Array<Record<string, unknown>> };
    try {
      manifest = JSON.parse(raw) as { connectors?: Array<Record<string, unknown>> };
    } catch {
      return undefined;
    }

    const connectors = manifest?.connectors;
    if (!Array.isArray(connectors)) return undefined;
    if (connectors.length === 0) return [];

    type ToolInsert = Omit<
      Tool,
      | 'workspaceTools'
      | 'jobs'
      | 'vulnerabilities'
      | 'assetTags'
      | 'provider'
      | 'workers'
      | 'parser'
      | 'isInstalled'
      | 'availableWorkersCount'
    >;

    const connectorEntries: Array<{ insert: ToolInsert; logoBase64?: string }> = [];
    const formerEntries: Array<{
      insert: ToolInsert;
      logoBase64?: string;
      formerSlugs: string[];
    }> = [];
    // Every slug in the manifest, including connectors skipped below: a
    // connector this platform cannot read is not removed, and orphan cleanup
    // must not delete it (that cascades to its config profiles and jobs).
    const manifestSlugs: string[] = [];
    const preinstalledSlugs: string[] = [];

    for (const rawEntry of connectors) {
      const slug = String((rawEntry['slug'] as string) ?? (rawEntry['name'] as string) ?? '').toLowerCase();
      if (!slug) continue;
      manifestSlugs.push(slug);
      const name = slug;
      const description =
        (rawEntry['description'] as string) ??
        (rawEntry['shortDescription'] as string) ??
        '';
      const version = (rawEntry['version'] as string) ?? '';
      const logoBase64 = rawEntry['logo'] as string | undefined;
      const { categories, skipped, unknownTargetTypes, unknownKinds } =
        parseManifestCategories(rawEntry['capabilities']);
      if (skipped.length > 0) {
        this.logger.warn(`Connector "${slug}": skipped capabilities ${skipped.join(', ')}`);
      }
      if (unknownTargetTypes.length > 0) {
        this.logger.warn(
          `Connector "${slug}" declares target types this platform does not support yet: ${unknownTargetTypes.join(', ')}`,
        );
      }
      if (unknownKinds.length > 0) {
        this.logger.warn(
          `Connector "${slug}" declares inputs or outputs this platform does not support yet: ${unknownKinds.join(', ')}`,
        );
      }
      if (categories.length === 0) {
        this.logger.warn(`Connector "${slug}" skipped: no supported capability`);
        continue;
      }
      if (rawEntry['preinstalled'] === true) preinstalledSlugs.push(slug);
      const author = String((rawEntry['author'] as string) ?? '').trim().toLowerCase();
      const isOfficialSupport = author === 'oasm';

      // logoUrl must mirror the manifest's logo presence exactly: a missing/empty
      // logo maps to SQL NULL (never a stale /connectors/<slug>.png path). The
      // value is assigned as `null` explicitly (not omitted) so TypeORM's INSERT
      // and `orUpdate` both write NULL rather than falling back to a DEFAULT.
      const hasLogo = typeof logoBase64 === 'string' && logoBase64.length > 0;
      const logoUrl = (hasLogo ? `/connectors/${name}.png` : null) as unknown as string;

      const insert: ToolInsert = {
        id: randomUUID(),
        name,
        description,
        categories,
        version,
        logoUrl,
        isBuiltIn: false,
        isOfficialSupport,
        type: WorkerType.CONNECTOR,
        priority: JobPriority.MEDIUM,
      };

      connectorEntries.push({ insert, logoBase64 });

      // A renamed connector keeps the rows of its old slugs (jobs, findings and
      // saved workflows reference them, and deleting one cascades), so they
      // are protected from the orphan cleanup and kept in step with the entry.
      const formerSlugs = Array.isArray(rawEntry['formerSlugs'])
        ? (rawEntry['formerSlugs'] as unknown[]).filter(
            (former): former is string =>
              typeof former === 'string' && former !== '' && former !== slug,
          )
        : [];
      manifestSlugs.push(...formerSlugs);
      formerEntries.push({ insert, logoBase64, formerSlugs });
    }

    // Only a former slug that has a row is synced: a fresh install never gets
    // one. The row keeps its id and name; the entry's data is applied to it
    // like to any connector row, which also converts a former built-in.
    const formerNames = formerEntries.flatMap((entry) => entry.formerSlugs);
    if (formerNames.length > 0) {
      const existingFormer = new Set(
        (
          await this.toolsRepository.find({
            where: { name: In(formerNames) },
          })
        ).map((tool) => tool.name),
      );
      for (const { insert, logoBase64, formerSlugs } of formerEntries) {
        for (const former of formerSlugs) {
          if (!existingFormer.has(former)) continue;
          connectorEntries.push({
            insert: {
              ...insert,
              id: randomUUID(),
              name: former,
              logoUrl: (insert.logoUrl
                ? `/connectors/${former}.png`
                : null) as unknown as string,
            },
            logoBase64,
          });
        }
      }
    }

    if (connectorEntries.length === 0) return manifestSlugs;

    // With unique(name), connector data overrides any existing tool with same slug,
    // regardless of its current type (BUILT_IN, PROVIDER, CONNECTOR). This handles:
    // - legacy officialSupportTools (nessus as PROVIDER) -> CONNECTOR
    // - leftover duplicates from unique(name,type) era (e.g., nuclei) -> single CONNECTOR
    const allConnectorNames = connectorEntries.map((e) => e.insert.name);

    // Fetch all existing tools that share a slug with manifest (any type)
    const existingTools = await this.toolsRepository.find({
      where: { name: In(allConnectorNames) },
    });
    // Group by name to handle leftover duplicates from unique(name,type) era
    const existingByName = new Map<string, Tool[]>();
    for (const t of existingTools) {
      if (!t.name) continue;
      const arr = existingByName.get(t.name) ?? [];
      arr.push(t);
      existingByName.set(t.name, arr);
    }
    // Deduplicate: keep one per name (prefer CONNECTOR, else first), migrate FKs from dups
    const existingMap =
      (await this.dedupeExistingTools(existingByName)) ?? new Map<string, Tool>();

    // Override existing tools with connector data (priority to manifest)
    await this.overrideExistingTools(connectorEntries, existingMap);

    const toUpsert: ToolInsert[] = [];
    const logoMap = new Map<string, string>();

    for (const { insert, logoBase64 } of connectorEntries) {
      if (logoBase64) {
        logoMap.set(insert.name, logoBase64);
      }
      // Remaining entries are truly new (no existing row)
      toUpsert.push(insert);
    }

    if (toUpsert.length > 0) {
      await this.upsertConnectorTools(toUpsert, logoMap);
    }

    // Cleanup connector orphans after successful sync (use original manifest names)
    await this.removeOrphanConnectorTools(manifestSlugs);

    // Cleanup legacy PROVIDER official-support tools no longer in manifest
    await this.removeOrphanProviderTools(manifestSlugs);

    // Backfill: existing workspaces get the rows a new workspace gets at
    // creation, including for a connector newly marked preinstalled. A
    // connector that stops being preinstalled keeps its rows and becomes an
    // ordinary installed connector the workspace can uninstall. A failure
    // leaves those workspaces without the rows until the next boot, so it is
    // logged; the connector rows above are already in place.
    try {
      await installPreinstalledTools(this.workspaceToolRepository.manager, preinstalledSlugs);
    } catch (error) {
      this.logger.error(
        `Preinstalled connector backfill failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return manifestSlugs;
  }

  /** Inserts the new connector rows, then uploads their logos. */
  private async upsertConnectorTools(
    toUpsert: Array<Pick<Tool, 'name'>>,
    logoMap: Map<string, string>,
  ): Promise<void> {
    // Commit to DB — unique is now (name) only, connector overrides any existing name
    await this.toolsRepository
      .createQueryBuilder()
      .insert()
      .orUpdate({
        conflict_target: ['name'],
        overwrite: ['description', 'logoUrl', 'version', 'priority', 'categories', 'type', 'isBuiltIn', 'isOfficialSupport'],
      })
      .values(toUpsert)
      .execute();

    // Upload logos only for the rows we just upserted that have base64
    const uploads: Promise<unknown>[] = [];
    for (const { name } of toUpsert) {
      const base64 = logoMap.get(name);
      if (!base64) continue;
      try {
        const buffer = this.decodeLogo(base64);
        if (!buffer) continue;
        const fileName = `connectors/${name}.png`;
        uploads.push(this.storageService.uploadFile(fileName, buffer, 'system').catch(() => undefined));
      } catch {
        // ignore malformed logo payload — DB row already saved
      }
    }

    if (uploads.length > 0) {
      await Promise.allSettled(uploads);
    }
  }

  /**
   * Keeps one row per connector name (prefer CONNECTOR, else first) and
   * migrates FKs from the duplicates. Resolves undefined, without touching
   * anything, while another replica holds the lock.
   */
  @Lock('connector-override-dedup', { ttl: 10_000 })
  private async dedupeExistingTools(
    existingByName: Map<string, Tool[]>,
  ): Promise<Map<string, Tool> | undefined> {
    const existingMap = new Map<string, Tool>();
    for (const [name, rows] of existingByName.entries()) {
      if (rows.length <= 1) {
        existingMap.set(name, rows[0]);
        continue;
      }
      // Keep the row that is already CONNECTOR if exists, otherwise first
      rows.sort((a, b) => {
        if (a.type === WorkerType.CONNECTOR && b.type !== WorkerType.CONNECTOR) return -1;
        if (b.type === WorkerType.CONNECTOR && a.type !== WorkerType.CONNECTOR) return 1;
        return 0;
      });
      const keeper = rows[0];
      existingMap.set(name, keeper);
      const dups = rows.slice(1);
      for (const dup of dups) {
        const dupId = dup.id;
        const keepId = keeper.id;
        if (!dupId || !keepId) continue;
        await this.workspaceToolRepository.manager.query(
          `DELETE FROM workspace_tools WHERE "toolId" = $1 AND "workspaceId" IN (SELECT "workspaceId" FROM workspace_tools WHERE "toolId" = $2)`,
          [dupId, keepId],
        );
        await this.workspaceToolRepository.manager.query(`UPDATE workspace_tools SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        await this.dataSource.query(`UPDATE workers SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        await this.workspaceToolRepository.manager.query(
          `DELETE FROM "tool_config_profiles" WHERE "toolId" = $1 AND ("workspaceId", "name") IN (SELECT "workspaceId", "name" FROM "tool_config_profiles" WHERE "toolId" = $2)`,
          [dupId, keepId],
        );
        await this.workspaceToolRepository.manager.query(`UPDATE "tool_config_profiles" SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        await this.workspaceToolRepository.manager.query(`UPDATE "jobs" SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        await this.workspaceToolRepository.manager.query(`UPDATE "vulnerabilities" SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        await this.workspaceToolRepository.manager.query(`UPDATE "asset_services_tags" SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        try {
          await this.workspaceToolRepository.manager.query(`UPDATE "asset_tags" SET "toolId" = $1 WHERE "toolId" = $2`, [keepId, dupId]);
        } catch {
          void 0; // ignore if asset_tags table/col not exists (legacy DB)
        }
        await this.toolsRepository.delete(dupId);
      }
    }
    return existingMap;
  }

  /**
   * Overrides existing tools with connector data (priority to manifest) and
   * removes every entry it handles from `connectorEntries`, leaving only the
   * truly new ones to insert.
   */
  @Lock('connector-override', { ttl: 10_000 })
  private async overrideExistingTools(
    connectorEntries: ConnectorOverride[],
    existingMap: Map<string, Tool>,
  ): Promise<void> {
    for (const entry of [...connectorEntries]) {
      const slug = entry.insert.name;
      const existing = existingMap.get(slug);
      if (!existing) continue;
      const needsUpdate =
        existing.type !== WorkerType.CONNECTOR ||
        existing.isBuiltIn !== false ||
        existing.isOfficialSupport !== entry.insert.isOfficialSupport ||
        existing.description !== entry.insert.description ||
        !sameCategories(existing.categories, entry.insert.categories) ||
        existing.version !== entry.insert.version ||
        existing.logoUrl !== entry.insert.logoUrl ||
        existing.priority !== entry.insert.priority;
      if (!needsUpdate) {
        // Already up-to-date, just remove from insert list
        const idx = connectorEntries.findIndex((e) => e.insert.name === slug);
        if (idx !== -1) connectorEntries.splice(idx, 1);
        continue;
      }
      const wasBuiltIn = existing.type === WorkerType.BUILT_IN;
      existing.type = WorkerType.CONNECTOR;
      existing.isBuiltIn = false;
      // A converted built-in must not keep its CLI template.
      existing.command = null;
      existing.isOfficialSupport = entry.insert.isOfficialSupport;
      existing.description = entry.insert.description;
      existing.categories = entry.insert.categories;
      existing.version = entry.insert.version;
      const staleLogoUrl = existing.logoUrl;
      existing.logoUrl = entry.insert.logoUrl;
      existing.priority = entry.insert.priority;
      // One transaction: if a job update fails the row stays BUILT_IN, so the
      // next boot converts it again (`wasBuiltIn` is only true until then).
      await this.dataSource.transaction(async (manager) => {
        await manager.save(Tool, existing);
        if (!wasBuiltIn) return;
        // A built-in screenshot job has no inputs; give it the web URL a new
        // job gets from the planner (step-inputs.ts `webUrl`: scheme of the
        // service's latest good HTTP response, an IPv6 literal bracketed
        // (`WEB_URL_HOST_SQL`, standing in for `isIP(host) === 6`; a stored
        // `host:port` is not one), default port omitted; keep the two in sync). Runs before the command clear
        // because both UPDATEs select the jobs that still carry a command.
        await manager.query(
          `UPDATE "jobs" j
              SET "inputs" = jsonb_build_object('target', web.scheme || '://' ||
                    ${WEB_URL_HOST_SQL} ||
                    CASE WHEN s."port" = CASE web.scheme WHEN 'https' THEN 443 ELSE 80 END
                         THEN '' ELSE ':' || s."port" END)
             FROM "asset_services" s
             JOIN "assets" a ON a."id" = s."assetId"
             CROSS JOIN LATERAL (
               SELECT CASE WHEN lower(hr."scheme") = 'http' THEN 'http' ELSE 'https' END AS scheme
                 FROM "http_responses" hr
                WHERE hr."assetServiceId" = s."id" AND hr."failed" = false
                ORDER BY hr."createdAt" DESC
                LIMIT 1
             ) web
            WHERE j."toolId" = $1 AND j."category" = $2
              AND j."command" IS NOT NULL AND j."inputs" IS NULL
              AND j."assetServiceId" = s."id"`,
          [existing.id, ToolCategory.SCREENSHOT],
        );
        // A service never probed (no good HTTP response) has no scheme. With
        // the command cleared below the connector would refuse a NULL target
        // forever, so guess it from the port: 80 → http://host, 443 →
        // https://host, any other port https://host:port; an IPv6 literal is
        // bracketed with the same `WEB_URL_HOST_SQL` as the UPDATE above.
        // Not the planner's rule: a new job is not planned on a service
        // without a web response.
        await manager.query(
          `UPDATE "jobs" j
              SET "inputs" = jsonb_build_object('target',
                    CASE s."port" WHEN 80 THEN 'http://' ELSE 'https://' END ||
                    ${WEB_URL_HOST_SQL} ||
                    CASE WHEN s."port" IN (80, 443) THEN '' ELSE ':' || s."port" END)
             FROM "asset_services" s
             JOIN "assets" a ON a."id" = s."assetId"
            WHERE j."toolId" = $1 AND j."category" = $2
              AND j."command" IS NOT NULL AND j."inputs" IS NULL
              AND j."assetServiceId" = s."id"`,
          [existing.id, ToolCategory.SCREENSHOT],
        );
        // Its jobs still carry the CLI command, and job dispatch treats
        // `command IS NOT NULL` as a built-in job (upstream-proxy filter).
        // Not only pending ones: in-progress and retryable failed jobs return
        // to PENDING on rejoin or in the stale-worker sweep.
        await manager.query(
          `UPDATE "jobs" SET "command" = NULL WHERE "toolId" = $1 AND "command" IS NOT NULL`,
          [existing.id],
        );
      });
      // Logo removed from the manifest: purge the now-orphaned stored object.
      // Best-effort — a storage failure must not abort the sync.
      if (staleLogoUrl && !entry.logoBase64) {
        await this.storageService.deleteFile(`connectors/${slug}.png`, 'system').catch(() => undefined);
      }
      if (entry.logoBase64) {
        try {
          const buffer = this.decodeLogo(entry.logoBase64);
          if (buffer) {
            await this.storageService.uploadFile(`connectors/${slug}.png`, buffer, 'system').catch(() => undefined);
          }
        } catch {
          // ignore malformed logo payload — DB row already saved
        }
      }
      const idx = connectorEntries.findIndex((e) => e.insert.name === slug);
      if (idx !== -1) connectorEntries.splice(idx, 1);
    }
  }

  /**
   * Decodes a manifest `logo` payload, stripping an optional data-URI prefix.
   * Returns null when the payload holds no bytes, so callers can skip the write
   * instead of storing an empty object.
   */
  private decodeLogo(base64: string): Buffer | null {
    const cleanBase64 = base64.includes(',') ? base64.split(',').pop()! : base64;
    const buffer = Buffer.from(cleanBase64, 'base64');
    return buffer.length > 0 ? buffer : null;
  }

  @Lock('connector-tools-sync', { ttl: 10_000 })
  private async removeOrphanConnectorTools(currentNames: string[]): Promise<void> {
    const dbConnectors = await this.toolsRepository.find({
      where: { type: WorkerType.CONNECTOR },
    });
    const orphans = dbConnectors.filter((t) => !currentNames.includes(t.name));
    if (orphans.length === 0) return;
    const orphanIds = orphans.map((t) => t.id!) .filter(Boolean);
    if (orphanIds.length === 0) return;

    await this.workspaceToolRepository
      .createQueryBuilder()
      .delete()
      .where('"toolId" IN (:...orphanIds)', { orphanIds })
      .execute();

    await this.toolsRepository.delete({ id: In(orphanIds) });
  }

  /**
    * Remove legacy PROVIDER tools with isOfficialSupport=true that are no longer
    * present in the connector manifest. These are leftovers from the old
    * official-support-tools era. Deletes workspace_tools first (FK: NO ACTION),
    * then the tool row. Other FKs (jobs, vulnerabilities, etc.) cascade.
    *
    * This is best-effort cleanup — failure should not block startup, so errors
    * are logged as warn (vs connector orphan which propagates to the outer
    * catch). Runs under a distributed lock.
    */
  @Lock('provider-tools-sync', { ttl: 10_000 })
  private async removeOrphanProviderTools(currentConnectorNames: string[]): Promise<void> {
    const legacyProviders = await this.toolsRepository.find({
      where: {
        type: WorkerType.PROVIDER,
        isOfficialSupport: true,
      },
    });
    const orphans = legacyProviders.filter((t) => !currentConnectorNames.includes(t.name));
    if (orphans.length === 0) return;

    const orphanIds = orphans.map((t) => t.id).filter(Boolean) as string[];
    if (orphanIds.length === 0) return;

    try {
      // Delete workspace_tools first (FK: NO ACTION — blocks tool deletion)
      await this.workspaceToolRepository
        .createQueryBuilder()
        .delete()
        .where('"toolId" IN (:...orphanIds)', { orphanIds })
        .execute();

      // Delete orphaned provider tools (jobs/vulnerabilities/asset_tags cascade)
      await this.toolsRepository.delete({ id: In(orphanIds) });
    } catch {
      // Best-effort legacy cleanup — must not block startup.
    }
  }

  /**
   * Remove built-in tools from the database that are no longer declared
   * in built-in-tools.ts. Deletes associated workspace_tools rows first
   * to avoid FK violations.
   *
   * A row named after a manifest slug is kept: it is a former built-in the
   * connector sync did not convert (e.g. its capabilities were skipped). So
   * is a former built-in missing from the manifest (an older bundled one).
   */
  @Lock('built-in-tools-sync', { ttl: 10_000 })
  private async removeOrphanBuiltInTools(manifestSlugs: string[]): Promise<void> {
    const keptNames = new Set([
      ...builtInTools.map((tool) => tool.name),
      ...manifestSlugs,
      ...FORMER_BUILT_IN_TOOLS,
    ]);
    const dbBuiltInTools = await this.toolsRepository.find({
      where: { type: WorkerType.BUILT_IN },
    });
    const orphanTools = dbBuiltInTools.filter((tool) => !keptNames.has(tool.name));

    if (orphanTools.length === 0) return;

    const orphanIds = orphanTools.map((tool) => tool.id);

    // Delete workspace_tools entries referencing orphaned tools first
    await this.workspaceToolRepository
      .createQueryBuilder()
      .delete()
      .where('"toolId" IN (:...orphanIds)', { orphanIds })
      .execute();

    // Then delete the orphaned tools
    await this.toolsRepository.delete({ id: In(orphanIds) });
  }
}

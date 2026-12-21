import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { WorkerType } from '@/common/enums/enum';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import { ToolSyncService } from '@/modules/tools/tool-sync.service';
import { ToolsService } from '@/modules/tools/tools.service';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import {
  cleanupE2eData,
  createUserWithWorkspace,
  type TestUser,
  type TestWorkspace,
} from './helpers/workspace';

/**
 * Preinstalled connectors (manifest `preinstalled: true`) are ordinary
 * `workspace_tools` rows (#983): written in the workspace-creation
 * transaction and backfilled by the tool sync, so every "is it installed"
 * query reads the row.
 */
describe('Preinstalled connectors as workspace_tools rows (e2e)', () => {
  jest.setTimeout(120_000);

  let testApp: TestApp;
  let owner: TestUser;
  let workspace: TestWorkspace;
  let headers: Record<string, string>;
  let slugs: string[];
  const bareWorkspaceIds: string[] = [];

  const preinstalledRows = async (workspaceId: string): Promise<number> => {
    const [{ count }] = await testApp.dataSource.query<Array<{ count: string }>>(
      `SELECT COUNT(*) AS count FROM workspace_tools wt
       JOIN tools t ON t.id = wt."toolId"
       WHERE wt."workspaceId" = $1 AND t.name = ANY($2)`,
      [workspaceId, slugs],
    );
    return Number(count);
  };

  const totalRows = async (): Promise<number> => {
    const [{ count }] = await testApp.dataSource.query<Array<{ count: string }>>(
      'SELECT COUNT(*) AS count FROM workspace_tools',
    );
    return Number(count);
  };

  // The private locked sync, i.e. what every boot runs.
  const runToolSync = (): Promise<unknown> =>
    testApp.app.get(ToolSyncService, { strict: false })['syncConnectorTools']();

  const preinstalledToolIds = async (): Promise<string[]> => {
    const rows = await testApp.dataSource.query<Array<{ id: string }>>(
      'SELECT id FROM tools WHERE type = $1 AND name = ANY($2)',
      [WorkerType.CONNECTOR, slugs],
    );
    return rows.map((row) => row.id);
  };

  beforeAll(async () => {
    testApp = await createTestApp();
    slugs = testApp.app
      .get(ConnectorRegistryService, { strict: false })
      .getAllConnectors()
      .filter((entry) => entry.preinstalled === true)
      .map((entry) => entry.slug);
    ({ user: owner, workspace, headers } = await createUserWithWorkspace(
      testApp.server,
      'preinstalled',
    ));
  });

  afterAll(async () => {
    if (testApp) {
      await cleanupE2eData(testApp.dataSource, {
        workspaceIds: [workspace?.id, ...bareWorkspaceIds].filter(Boolean),
        userIds: owner ? [owner.userId] : [],
      });
    }
    await closeTestApp(testApp?.app);
  });

  it('the manifest ships preinstalled connectors', () => {
    expect(slugs.length).toBeGreaterThan(0);
  });

  it('a new workspace gets a row per preinstalled connector', async () => {
    expect(await preinstalledRows(workspace.id)).toBe(slugs.length);
  });

  it('the tool sync backfills a workspace without rows, and a second run adds nothing', async () => {
    const [{ id }] = await testApp.dataSource.query<Array<{ id: string }>>(
      'INSERT INTO workspaces (name) VALUES ($1) RETURNING id',
      [`e2e-bare-${randomUUID()}`],
    );
    bareWorkspaceIds.push(id);
    expect(await preinstalledRows(id)).toBe(0);

    await runToolSync();
    expect(await preinstalledRows(id)).toBe(slugs.length);
    const afterFirst = await totalRows();

    await runToolSync();
    expect(await totalRows()).toBe(afterFirst);
    expect(await preinstalledRows(id)).toBe(slugs.length);
  });

  // A workspace inserted the way an older core replica does (no creation
  // event handler) gets its rows from the periodic backfill, no boot needed.
  it('the periodic backfill installs them in a workspace created without rows', async () => {
    const [{ id }] = await testApp.dataSource.query<Array<{ id: string }>>(
      'INSERT INTO workspaces (name) VALUES ($1) RETURNING id',
      [`e2e-bare-${randomUUID()}`],
    );
    bareWorkspaceIds.push(id);
    expect(await preinstalledRows(id)).toBe(0);

    await testApp.app.get(ToolsService, { strict: false }).backfillPreinstalledTools();

    expect(await preinstalledRows(id)).toBe(slugs.length);
  });

  it('every listing endpoint reports them installed', async () => {
    const ids = await preinstalledToolIds();

    const list = await request(testApp.server)
      .get('/api/tools')
      .query({ limit: 100 })
      .set(headers)
      .expect(200);
    const listed = (list.body as { data: Array<Record<string, unknown>> }).data
      .filter((tool) => ids.includes(tool.id as string));
    expect(listed).toHaveLength(ids.length);
    for (const tool of listed) {
      expect(tool).toEqual(
        expect.objectContaining({ isInstalled: true, isReady: true, preinstalled: true }),
      );
    }

    const installed = await request(testApp.server)
      .get('/api/tools/installed')
      .set(headers)
      .expect(200);
    const installedIds = (installed.body as { data: Array<{ id: string }> }).data.map(
      (tool) => tool.id,
    );
    expect(installedIds).toEqual(expect.arrayContaining(ids));

    for (const id of ids) {
      const detail = await request(testApp.server)
        .get(`/api/tools/${id}`)
        .set(headers)
        .expect(200);
      expect(detail.body).toEqual(
        expect.objectContaining({ isInstalled: true, isReady: true, preinstalled: true }),
      );
    }
  });

  it('the built_in filter returns only BUILT_IN rows', async () => {
    const res = await request(testApp.server)
      .get('/api/tools')
      .query({ type: WorkerType.BUILT_IN, limit: 100 })
      .set(headers)
      .expect(200);
    const types = (res.body as { data: Array<{ type: WorkerType }> }).data.map(
      (tool) => tool.type,
    );
    expect(types.every((type) => type === WorkerType.BUILT_IN)).toBe(true);
  });

  it('uninstall is refused and the row stays', async () => {
    const [toolId] = await preinstalledToolIds();

    const res = await request(testApp.server)
      .post('/api/tools/uninstall')
      .set(headers)
      .send({ toolId })
      .expect(400);
    expect((res.body as { message: string }).message).toBe(
      'Preinstalled tools cannot be uninstalled.',
    );
    expect(await preinstalledRows(workspace.id)).toBe(slugs.length);
  });

  it('getToolByNames(isInstalled) does not count another workspace’s install', async () => {
    const [connector] = await testApp.dataSource.query<Array<{ id: string; name: string }>>(
      `SELECT id, name FROM tools WHERE type = $1 AND NOT (name = ANY($2)) LIMIT 1`,
      [WorkerType.CONNECTOR, slugs],
    );
    expect(connector).toBeDefined();
    const newWorkspace = async (): Promise<string> => {
      const [{ id }] = await testApp.dataSource.query<Array<{ id: string }>>(
        'INSERT INTO workspaces (name) VALUES ($1) RETURNING id',
        [`e2e-bare-${randomUUID()}`],
      );
      bareWorkspaceIds.push(id);
      return id;
    };
    const installedIn = await newWorkspace();
    const other = await newWorkspace();
    await testApp.dataSource.query(
      'INSERT INTO workspace_tools ("toolId", "workspaceId") VALUES ($1, $2)',
      [connector.id, installedIn],
    );
    const tools = testApp.app.get(ToolsService, { strict: false });
    const lookup = (workspaceId?: string) =>
      tools
        .getToolByNames({ names: [connector.name], isInstalled: true, workspaceId })
        .then((rows) => rows.map((row) => row.name));

    expect(await lookup(installedIn)).toEqual([connector.name]);
    expect(await lookup(other)).toEqual([]);
    expect(await lookup(undefined)).toEqual([]);

    await testApp.dataSource.query(
      'UPDATE workspace_tools SET "isEnabled" = false WHERE "workspaceId" = $1',
      [installedIn],
    );
    expect(await lookup(installedIn)).toEqual([]);
  });

  // #974 phase 2, decision 1: an upgraded install still has the built-in
  // screenshot row and its jobs. The sync converts the row in place and gives
  // the jobs the web URL the planner would give a new one (step-inputs.ts).
  it('converts a built-in screenshot row (former slug of obscura) and gives its jobs web URL inputs', async () => {
    const one = async (sql: string, params: unknown[]): Promise<string> =>
      (await testApp.dataSource.query<Array<{ id: string }>>(sql, params))[0].id;
    const domain = `e2e-shot-${randomUUID()}.example.com`;
    // The connector is now `obscura`; `screenshot` is its former slug, so a
    // fresh install has no such row. Recreate the one an upgraded install keeps.
    const [tool] = await testApp.dataSource.query<Array<{ id: string }>>(
      `INSERT INTO tools (name, type, "isBuiltIn", command, categories)
       VALUES ('screenshot', $1, true, 'screenshot {{value}}', $2::jsonb) RETURNING id`,
      [
        WorkerType.BUILT_IN,
        JSON.stringify([
          { name: 'screenshot', inputs: ['web'], produces: [], targetTypes: ['DOMAIN', 'IP', 'CIDR'] },
        ]),
      ],
    );
    const targetId = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domain, workspace.id],
    );
    const assetId = await one(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2) RETURNING id`,
      [domain, targetId],
    );
    const otherHost = `other-${domain}`;
    const otherAssetId = await one(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2) RETURNING id`,
      [otherHost, targetId],
    );
    const serviceJob = async (
      port: number,
      scheme: string | null,
      [host, onAsset] = [domain, assetId],
    ): Promise<string> => {
      const serviceId = await one(
        `INSERT INTO asset_services (value, port, "assetId") VALUES ($1, $2, $3) RETURNING id`,
        [`${host}:${port}`, port, onAsset],
      );
      if (scheme) {
        await testApp.dataSource.query(
          `INSERT INTO http_responses ("assetServiceId", failed, status_code, scheme) VALUES ($1, false, 200, $2)`,
          [serviceId, scheme],
        );
      }
      return one(
        `INSERT INTO jobs (status, category, command, priority, "assetId", "toolId", "assetServiceId")
         VALUES ('pending', 'screenshot', $1, 4, $2, $3, $4) RETURNING id`,
        [`screenshot ${host}:${port}`, onAsset, tool.id, serviceId],
      );
    };
    const https = await serviceJob(443, 'https');
    const http = await serviceJob(8080, 'http');
    const neverProbed = await serviceJob(22, null);
    const neverProbedTls = await serviceJob(443, null, [otherHost, otherAssetId]);
    const neverProbedPlain = await serviceJob(80, null, [otherHost, otherAssetId]);
    // An IP target's asset value is the bare IPv6 literal.
    const v6Host = `2001:db8::${randomUUID().slice(0, 4)}`;
    const v6AssetId = await one(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2) RETURNING id`,
      [v6Host, targetId],
    );
    const v6Default = await serviceJob(443, 'https', [v6Host, v6AssetId]);
    const v6Port = await serviceJob(8443, 'https', [v6Host, v6AssetId]);
    const v6NeverProbed = await serviceJob(22, null, [v6Host, v6AssetId]);
    // A third-party subdomain result stored with a port is not IPv6.
    const portHost = `port-${domain}:8443`;
    const portAssetId = await one(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2) RETURNING id`,
      [portHost, targetId],
    );
    const portHostJob = await serviceJob(443, 'https', [portHost, portAssetId]);
    const portHostNeverProbed = await serviceJob(22, null, [portHost, portAssetId]);
    // Hex digits, dots and one colon: looks like IPv6 to a loose test, is not.
    const v4Port = `198.51.100.${Math.floor(Math.random() * 254) + 1}:8080`;
    const v4PortAssetId = await one(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2) RETURNING id`,
      [v4Port, targetId],
    );
    const v4PortJob = await serviceJob(443, 'https', [v4Port, v4PortAssetId]);
    const v4PortNeverProbed = await serviceJob(22, null, [v4Port, v4PortAssetId]);

    try {
      await runToolSync();

      const [row] = await testApp.dataSource.query<Array<{ id: string; type: string; command: string | null }>>(
        `SELECT id, type, command FROM tools WHERE name = 'screenshot'`,
      );
      expect(row).toEqual({ id: tool.id, type: WorkerType.CONNECTOR, command: null });
      const jobs = await testApp.dataSource.query<
        Array<{ id: string; command: string | null; inputs: Record<string, string> | null }>
      >(`SELECT id, command, inputs FROM jobs WHERE "assetId" = ANY($1)`, [[assetId, otherAssetId, v6AssetId, portAssetId, v4PortAssetId]]);
      const byId = new Map(jobs.map((job) => [job.id, job]));
      expect(jobs.every((job) => job.command === null)).toBe(true);
      expect(byId.get(https)?.inputs).toEqual({ target: `https://${domain}` });
      expect(byId.get(http)?.inputs).toEqual({ target: `http://${domain}:8080` });
      // No good HTTP response: the https fallback, so the connector can run it.
      expect(byId.get(neverProbed)?.inputs).toEqual({ target: `https://${domain}:22` });
      expect(byId.get(neverProbedTls)?.inputs).toEqual({ target: `https://${otherHost}` });
      // Port 80 speaks plain HTTP: https://host:80 would be a TLS handshake
      // against it and an empty screenshot.
      expect(byId.get(neverProbedPlain)?.inputs).toEqual({ target: `http://${otherHost}` });
      expect(byId.get(v6Default)?.inputs).toEqual({ target: `https://[${v6Host}]` });
      expect(byId.get(v6Port)?.inputs).toEqual({ target: `https://[${v6Host}]:8443` });
      expect(byId.get(v6NeverProbed)?.inputs).toEqual({ target: `https://[${v6Host}]:22` });
      expect(byId.get(portHostJob)?.inputs).toEqual({ target: `https://${portHost}` });
      expect(byId.get(portHostNeverProbed)?.inputs).toEqual({ target: `https://${portHost}:22` });
      expect(byId.get(v4PortJob)?.inputs).toEqual({ target: `https://${v4Port}` });
      expect(byId.get(v4PortNeverProbed)?.inputs).toEqual({ target: `https://${v4Port}:22` });
    } finally {
      // Cascades to the asset, its services and jobs.
      await testApp.dataSource.query('DELETE FROM targets WHERE id = $1', [targetId]);
      await testApp.dataSource.query('DELETE FROM tools WHERE id = $1', [tool.id]);
    }
  });
});

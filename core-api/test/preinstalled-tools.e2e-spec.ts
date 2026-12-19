import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { WorkerType } from '@/common/enums/enum';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import { ToolSyncService } from '@/modules/tools/tool-sync.service';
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
});

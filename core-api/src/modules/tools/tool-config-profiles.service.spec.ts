/* eslint-disable @typescript-eslint/no-unsafe-return */


import type { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import { _resetValidatorCache } from '@/modules/tools/validators/tool-config-profiles.validator';
import type { Tool } from '@/modules/tools/entities/tools.entity';
import type { WorkspaceEncryptionService } from '@/services/workspace-encryption/workspace-encryption.service';
import type { Repository } from 'typeorm';
import type { ToolConfigProfile } from './entities/tool-config-profiles.entity';
import {
  decryptProfile,
  encryptProfile,
} from './validators/tool-config-profiles.crypto';
import { ToolConfigProfilesService } from './tool-config-profiles.service';
import { ConflictError, InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';

// --- Mocks ---
const mockRepo = () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  save: jest.fn(),
  remove: jest.fn(),
  create: jest.fn(),
  createQueryBuilder: jest.fn(),
  manager: { transaction: jest.fn() },
  count: jest.fn().mockResolvedValue(0),
});

const nucleiSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    severity: {
      type: 'array',
      items: { type: 'string', enum: ['info', 'low', 'medium', 'high', 'critical'] },
    },
    tags: { type: 'array', items: { type: 'string' } },
    rateLimit: { type: 'integer' },
    concurrency: { type: 'integer' },
    followRedirects: { type: 'boolean' },
  },
  additionalProperties: false,
};

const schemaWithPassword: Record<string, unknown> = {
  type: 'object',
  properties: {
    apiKey: { type: 'string', 'ui:widget': 'password' },
    target: { type: 'string' },
  },
};

describe('ToolConfigProfilesService', () => {
  let service: ToolConfigProfilesService;
  let profilesRepo: ReturnType<typeof mockRepo>;
  let toolsRepo: ReturnType<typeof mockRepo>;
  let connectorRegistry: ConnectorRegistryService;
  let encryptionService: WorkspaceEncryptionService;
  let dataSource: { transaction: jest.Mock; query: jest.Mock };

  beforeEach(() => {
    _resetValidatorCache();
    profilesRepo = mockRepo();
    toolsRepo = mockRepo();

    connectorRegistry = {
      getConnector: jest.fn(),
    } as unknown as ConnectorRegistryService;

    encryptionService = {
      getDEK: jest.fn().mockResolvedValue(Buffer.alloc(32)),
    } as unknown as WorkspaceEncryptionService;

    dataSource = { transaction: jest.fn(), query: jest.fn() };

    service = new ToolConfigProfilesService(
      profilesRepo as unknown as Repository<ToolConfigProfile>,
      toolsRepo as unknown as Repository<Tool>,
      connectorRegistry,
      encryptionService,
      dataSource as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const wsId = 'ws-000';
  const toolId = 'tool-000';
  const mockTool = { id: toolId, name: 'nuclei' } as Tool;
  const mockProfile = (overrides: Partial<ToolConfigProfile> = {}) =>
    ({
      id: 'prof-001',
      name: 'default',
      config: { severity: ['high'] },
      isDefault: false,
      tool: mockTool,
      workspace: { id: wsId },
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }) as unknown as ToolConfigProfile;

  // ── CREATE ───────────────────────────────────────────────────────────

  it('create happy — encrypts sensitive fields before save', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });
    toolsRepo.findOne.mockResolvedValue(mockTool);
    profilesRepo.save.mockImplementation((p) => p);
    profilesRepo.create.mockImplementation((p) => p);

    const result = await service.create(wsId, toolId, {
      name: 'prod',
      config: { apiKey: 'secret123', target: 'example.com' },
    });

    // The saved entity must have encrypted apiKey, plain target
    expect(profilesRepo.save).toHaveBeenCalledTimes(1);
    const savedConfig = (profilesRepo.save.mock.calls[0][0] as ToolConfigProfile).config;
    expect(savedConfig.apiKey).not.toBe('secret123');
    expect(savedConfig.target).toBe('example.com');
    expect(result).toBeDefined();
  });

  it('create — duplicate name returns 409', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: nucleiSchema,
    });
    toolsRepo.findOne.mockResolvedValue(mockTool);
    // findOne for duplicate check returns existing profile
    profilesRepo.findOne.mockResolvedValue(mockProfile());

    await expect(
      service.create(wsId, toolId, { name: 'default', config: {} }),
    ).rejects.toThrow(ConflictError);
  });

  it('create — invalid config returns 400 with Ajv error paths', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: nucleiSchema,
    });
    toolsRepo.findOne.mockResolvedValue(mockTool);
    profilesRepo.findOne.mockResolvedValue(null);

    await expect(
      service.create(wsId, toolId, {
        name: 'bad',
        config: { severity: ['invalid'] },
      }),
    ).rejects.toThrow(InvalidInputError);
  });

  it('create — unknown tool throws', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue(null);
    toolsRepo.findOne.mockResolvedValue(mockTool);

    await expect(
      service.create(wsId, toolId, { name: 'x', config: {} }),
    ).rejects.toThrow(/unknown tool/i);
  });

  // ── No configSchema: inputs schemas never stand in for config ─────
  const capabilityWithInputs = {
    name: 'vulnerabilities',
    targetTypes: ['domain'],
    inputsSchema: {
      type: 'object',
      properties: {
        apiKey: { type: 'string', 'ui:widget': 'password' },
        target: { type: 'string', format: 'uri' },
      },
      required: ['target'],
    },
  };

  it('create — stores config unvalidated when the connector has no configSchema', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'wpscan', slug: 'wpscan',
      capabilities: [capabilityWithInputs],
    });
    toolsRepo.findOne.mockResolvedValue({ id: toolId, name: 'wpscan' });
    profilesRepo.findOne.mockResolvedValue(null);
    profilesRepo.save.mockImplementation((p) => p);
    profilesRepo.create.mockImplementation((p) => p);

    // Would fail the capability inputsSchema (no target) — it must not be used.
    const result = await service.create(wsId, toolId, { name: 'default', config: {} });

    expect(result).toBeDefined();
    expect(profilesRepo.save).toHaveBeenCalledTimes(1);
  });

  it('list — does not mask from a capability inputsSchema', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'wpscan', slug: 'wpscan',
      capabilities: [capabilityWithInputs],
    });
    const profile = mockProfile({
      config: { apiKey: 'secretvalue123', target: 'example.com' },
    });
    profilesRepo.find.mockResolvedValue([profile]);

    const result = await service.list(wsId, toolId);

    expect(result[0].config).toEqual({ apiKey: 'secretvalue123', target: 'example.com' });
  });

  it('create — isDefault defaults to false', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: nucleiSchema,
    });
    toolsRepo.findOne.mockResolvedValue(mockTool);
    profilesRepo.findOne.mockResolvedValue(null);
    profilesRepo.count.mockResolvedValue(1); // existing profile exists → new one is NOT default
    profilesRepo.save.mockImplementation((p) => p);
    profilesRepo.create.mockImplementation((p) => p);

    await service.create(wsId, toolId, { name: 'no-default', config: {} });

    const saved = profilesRepo.save.mock.calls[0][0] as ToolConfigProfile;
    expect(saved.isDefault).toBe(false);
  });

  it('create — empty config allowed', async () => {
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: nucleiSchema,
    });
    toolsRepo.findOne.mockResolvedValue(mockTool);
    profilesRepo.findOne.mockResolvedValue(null);
    profilesRepo.save.mockImplementation((p) => p);
    profilesRepo.create.mockImplementation((p) => p);

    const result = await service.create(wsId, toolId, {
      name: 'empty',
      config: {},
    });
    expect(result).toBeDefined();
  });

  // ── UPDATE ───────────────────────────────────────────────────────────

  it('update happy — re-validates and encrypts', async () => {
    const existing = mockProfile({
      config: { apiKey: 'old-encrypted', target: 'old.com' },
    });
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });
    toolsRepo.findOne.mockResolvedValue(mockTool);
    profilesRepo.findOne
      .mockResolvedValueOnce(existing) // findOwned
      .mockResolvedValueOnce(null);    // dup check (new name unique)
    profilesRepo.save.mockImplementation((p) => p);

    await service.update(wsId, 'prof-001', {
      name: 'updated',
      config: { apiKey: 'newsecret', target: 'new.com' },
    });

    const savedConfig = (profilesRepo.save.mock.calls[0][0] as ToolConfigProfile).config;
    expect(savedConfig.apiKey).not.toBe('newsecret');
    expect(savedConfig.target).toBe('new.com');
  });

  it('update — rename/isDefault only does NOT re-encrypt ciphertext (round-trips to original plaintext)', async () => {
    const dek = Buffer.alloc(32);
    const encrypted = encryptProfile(
      { apiKey: 'secret123', target: 'x.com' },
      ['apiKey'],
      dek,
    );
    const existing = mockProfile({
      id: 'prof-001',
      name: 'default',
      config: encrypted,
    });
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nessus',
      slug: 'nessus',
      configSchema: schemaWithPassword,
    });
    toolsRepo.findOne.mockResolvedValue({ id: toolId, name: 'nessus' });
    profilesRepo.findOne
      .mockResolvedValueOnce(existing) // findOwned
      .mockResolvedValueOnce(null);    // dup check (new name unique)
    profilesRepo.save.mockImplementation((p) => p);

    await service.update(wsId, 'prof-001', { name: 'renamed' });

    expect(profilesRepo.save).toHaveBeenCalledTimes(1);
    const saved = profilesRepo.save.mock.calls[0][0] as ToolConfigProfile;
    expect(saved.name).toBe('renamed');
    // Decrypting the persisted config must yield the ORIGINAL plaintext.
    // A second encryption pass over ciphertext (double-encrypt) would leave
    // one decrypt layer's output still encrypted, failing this assertion.
    expect(decryptProfile(saved.config, ['apiKey'], dek)).toEqual({
      apiKey: 'secret123',
      target: 'x.com',
    });
  });

  it('update — MASKED secret is preserved byte-for-byte (no overwrite, no double-encrypt)', async () => {
    const dek = Buffer.alloc(32);
    const encrypted = encryptProfile(
      { apiToken: 'PLAINTOKEN-ABCD1234', maxThreads: 5 },
      ['apiToken'],
      dek,
    );
    const preUpdateCiphertext = encrypted.apiToken as string;
    const existing = mockProfile({
      id: 'prof-mask',
      name: 'zz-mask',
      config: { ...encrypted },
    });
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'wpscan',
      slug: 'wpscan',
      configSchema: {
        type: 'object',
        required: ['apiToken'],
        properties: {
          apiToken: { type: 'string', 'ui:widget': 'password' },
          maxThreads: { type: 'integer' },
        },
        additionalProperties: false,
      },
    });
    toolsRepo.findOne.mockResolvedValue({ id: toolId, name: 'wpscan' });
    profilesRepo.findOne
      .mockResolvedValueOnce(existing) // findOwned
      .mockResolvedValueOnce(null);    // dup check
    profilesRepo.save.mockImplementation((p) => p);

    // Client echoes back the masked value the API returned.
    await service.update(wsId, 'prof-mask', {
      config: { apiToken: '****1234', maxThreads: 6 },
    });

    const saved = profilesRepo.save.mock.calls[0][0] as ToolConfigProfile;
    const savedConfig = saved.config;
    // Byte-identity proves the real secret ciphertext was carried over intact.
    expect(savedConfig.apiToken).toBe(preUpdateCiphertext);
    // Genuinely-new non-sensitive field is updated.
    expect(savedConfig.maxThreads).toBe(6);
    // Round-trip still yields the ORIGINAL plaintext (no double-encrypt).
    expect(decryptProfile(savedConfig, ['apiToken'], dek)).toEqual({
      apiToken: 'PLAINTOKEN-ABCD1234',
      maxThreads: 6,
    });
  });

  it('update — NEW real secret replaces ciphertext and round-trips to the new plaintext', async () => {
    const dek = Buffer.alloc(32);
    const encrypted = encryptProfile(
      { apiToken: 'OLD-TOKEN-0000', maxThreads: 5 },
      ['apiToken'],
      dek,
    );
    const preUpdateCiphertext = encrypted.apiToken as string;
    const existing = mockProfile({
      id: 'prof-real',
      name: 'zz-real',
      config: { ...encrypted },
    });
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'wpscan',
      slug: 'wpscan',
      configSchema: {
        type: 'object',
        required: ['apiToken'],
        properties: {
          apiToken: { type: 'string', 'ui:widget': 'password' },
          maxThreads: { type: 'integer' },
        },
        additionalProperties: false,
      },
    });
    toolsRepo.findOne.mockResolvedValue({ id: toolId, name: 'wpscan' });
    profilesRepo.findOne
      .mockResolvedValueOnce(existing) // findOwned
      .mockResolvedValueOnce(null);    // dup check
    profilesRepo.save.mockImplementation((p) => p);

    await service.update(wsId, 'prof-real', {
      config: { apiToken: 'NEW-TOKEN-9999', maxThreads: 7 },
    });

    const saved = profilesRepo.save.mock.calls[0][0] as ToolConfigProfile;
    const savedConfig = saved.config;
    expect(savedConfig.apiToken).not.toBe(preUpdateCiphertext);
    expect(decryptProfile(savedConfig, ['apiToken'], dek)).toEqual({
      apiToken: 'NEW-TOKEN-9999',
      maxThreads: 7,
    });
  });

  // ── setDefault ───────────────────────────────────────────────────────
  it('setDefault switches old default off atomically', async () => {
    const oldDefault = mockProfile({
      id: 'prof-old',
      isDefault: true,
      config: {},
    });
    const target = mockProfile({ id: 'prof-new', isDefault: false, config: {} });

    profilesRepo.findOne
      .mockResolvedValueOnce(target)      // find target profile
      .mockResolvedValueOnce(oldDefault);  // find current default

    // Transaction callback: execute both writes
    dataSource.transaction.mockImplementation(
      async (cb: (m: unknown) => Promise<unknown>) => {
        const mockManager = {
                save: jest.fn().mockImplementation((entity: unknown) => entity as any),
          findOne: jest.fn().mockResolvedValue(oldDefault),
        };
        return cb(mockManager);
      },
    );

    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: nucleiSchema,
    });

    await service.setDefault(wsId, 'prof-new');

    // Verify the transaction was called
    expect(dataSource.transaction).toHaveBeenCalledTimes(1);

    // The transaction callback ran inside service.setDefault.
    // Verify it by re-executing with a properly mocked manager.
    const txFn = dataSource.transaction.mock.calls[0][0];
    const mockManager = { save: jest.fn(), findOne: jest.fn().mockResolvedValue(oldDefault) };
    await txFn(mockManager);

    // Old default unset + new default set = 2 save calls
    expect(mockManager.save).toHaveBeenCalledTimes(2);
  });

  // ── DELETE ───────────────────────────────────────────────────────────

  it('delete removes profile unconditionally', async () => {
    const profile = mockProfile({ id: 'prof-001', config: {} });
    profilesRepo.findOne.mockResolvedValue(profile);
    profilesRepo.remove.mockImplementation((p) => p);

    await service.remove(wsId, 'prof-001');

    expect(profilesRepo.remove).toHaveBeenCalledWith(profile);
  });

  it('delete — profile not found throws', async () => {
    profilesRepo.findOne.mockResolvedValue(null);

    await expect(service.remove(wsId, 'prof-missing')).rejects.toThrow();
  });

  it('delete — findOwned loads workspace and tool relations before ownership check', async () => {
    const profile = mockProfile({ id: 'prof-001', config: {} });
    profilesRepo.findOne.mockResolvedValue(profile);
    profilesRepo.remove.mockImplementation((p) => p);

    await service.remove(wsId, 'prof-001');

    // findOwned() reads (profile.workspace).id — the workspace relation must
    // be eager-loaded too, or the real TypeORM entity (undefined relation)
    // crashes with TypeError on getOne/update/setDefault/remove.
    expect(profilesRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        relations: expect.arrayContaining(['workspace', 'tool']),
      }),
    );
  });

  // ── REMOVE: orphan configProfileId guard (RED+GREEN) ─────────────────

  it('remove — referenced by job (jobs.configProfileId) throws 409', async () => {
    const profile = mockProfile({ id: 'prof-linked', config: {} });
    profilesRepo.findOne.mockResolvedValue(profile);
    profilesRepo.remove.mockImplementation((p) => p);

    dataSource.query.mockResolvedValue([{ id: 'job-ref' }]);

    await expect(
      service.remove(wsId, 'prof-linked'),
    ).rejects.toThrow(new ConflictError('Cannot delete profile prof-linked: referenced by Job #job-ref'));
  });

  it('remove — job-ref query reaches workspace via asset→target join (no jobs.workspaceId)', async () => {
    const profile = mockProfile({ id: 'prof-linked', config: {} });
    profilesRepo.findOne.mockResolvedValue(profile);
    profilesRepo.remove.mockImplementation((p) => p);
    dataSource.query.mockResolvedValue([]);

    await service.remove(wsId, 'prof-linked');

    // Regression: the "jobs" table has no workspaceId column. Workspace must
    // be derived through jobs.assetId → assets.targetId → targets.workspaceId.
    const [sql, params] = dataSource.query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toMatch(/"workspaceId"\s+IN/i);
    expect(sql).not.toMatch(/j2?\."workspaceId"/i);
    expect(sql).toMatch(/JOIN\s+"assets"[\s\S]*JOIN\s+"targets"/i);
    expect(sql).toMatch(/t\."workspaceId"\s*=\s*\$2/);
    expect(params).toEqual(['prof-linked', wsId]);
  });

  it('remove — referenced by workflow (content jsonb jobs[]) throws 409', async () => {
    const profile = mockProfile({ id: 'prof-wf', config: {} });
    profilesRepo.findOne.mockResolvedValue(profile);
    profilesRepo.remove.mockImplementation((p) => p);

    // First query (jobs) returns nothing; second query (workflows) matches
    dataSource.query.mockResolvedValueOnce([])
                                  .mockResolvedValueOnce([{ name: 'my-workflow', wf_id: 'wf-1' }]);

    await expect(
      service.remove(wsId, 'prof-wf'),
    ).rejects.toThrow(new ConflictError('Cannot delete profile prof-wf: referenced by Workflow my-workflow (#wf-1)'));

    // Regression: the workflow query must bind BOTH params ($1 workspaceId,
    // $2 jsonb array of jobs) — previously it passed 2 params but only had $1.
    const [sql, params] = dataSource.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toMatch(/@>\s*\$2::jsonb/);
    expect(params).toEqual([wsId, JSON.stringify([{ configProfileId: 'prof-wf' }])]);
  });

  it('remove — no one uses it deletes successfully', async () => {
    const profile = mockProfile({ id: 'prof-standalone', isDefault: false });
    profilesRepo.findOne.mockResolvedValueOnce(profile); // findOwned
    profilesRepo.remove.mockImplementation((p) => p);
    dataSource.query.mockResolvedValue([]);

    // No next profile exists (only deleted one)
    profilesRepo.findOne.mockResolvedValue(null); // next lookup

    await service.remove(wsId, 'prof-standalone');

    expect(profilesRepo.remove).toHaveBeenCalledWith(profile);
  });

  it('remove — deleting default reassigns next profile as default', async () => {
    const profile = mockProfile({ id: 'prof-old-default', isDefault: true });
    profilesRepo.findOne.mockResolvedValueOnce(profile); // findOwned
    profilesRepo.remove.mockImplementation((p) => p);
    dataSource.query.mockResolvedValue([]);

    const nextProfile = mockProfile({ id: 'prof-next', isDefault: false });
    profilesRepo.findOne.mockResolvedValue(nextProfile); // next lookup
    profilesRepo.save.mockImplementation((p) => p);

    await service.remove(wsId, 'prof-old-default');

    expect(profilesRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'prof-next', isDefault: true }),
    );
  });

  // ── LIST ─────────────────────────────────────────────────────────────

  it('list returns masked profiles (secrets hidden)', async () => {
    const profile = mockProfile({
      id: 'prof-001',
      config: { apiKey: 'enc:abc123xyz', target: 'example.com' },
    });
    profilesRepo.find.mockResolvedValue([profile]);

    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    const result = await service.list(wsId, toolId);

    expect(result).toHaveLength(1);
    // apiKey should be masked, target should be plain
    const cfg = result[0].config;
    expect(cfg.apiKey).toMatch(/^\*\*\*\*/);
    expect(cfg.target).toBe('example.com');
  });

  // ── GET ONE ──────────────────────────────────────────────────────────

  it('get returns masked profile', async () => {
    const profile = mockProfile({
      id: 'prof-001',
      config: { apiKey: 'enc:secret', target: 't.com' },
    });
    profilesRepo.findOne.mockResolvedValue(profile);
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    const result = await service.getOne(wsId, 'prof-001');

    expect(result).toBeDefined();
    const cfg = (result).config;
    expect(cfg.apiKey).toMatch(/^\*\*\*\*/);
    expect(cfg.target).toBe('t.com');
  });

  it('getOne loads tool relation for masking', async () => {
    const profile = mockProfile({
      id: 'prof-001',
      config: { apiKey: 'enc:secret', target: 't.com' },
    });
    profilesRepo.findOne.mockResolvedValue(profile);
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    await service.getOne(wsId, 'prof-001');

    // Verify findOne (via findOwned) was called with workspace + tool relations
    expect(profilesRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        relations: expect.arrayContaining(['workspace', 'tool']),
      }),
    );
  });

  it('list — loads tool relation for masking', async () => {
    profilesRepo.find.mockResolvedValue([]);

    await service.list(wsId, toolId);

    // Regression guard: maskConfig() dereferences (profile.tool).name, so the
    // find must eager-load the tool relation or it crashes with TypeError.
    expect(profilesRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        relations: expect.arrayContaining(['tool']),
      }),
    );
  });

  it('list — profile with unloaded tool relation does not throw and returns unchanged', async () => {
    // Simulates the real TypeORM shape when relations are NOT loaded:
    // profile.tool is undefined, not a Tool object.
    const profile = mockProfile({
      tool: undefined as unknown as Tool,
      config: { apiKey: 'supersecretvalue', target: 'x.com' },
    });
    profilesRepo.find.mockResolvedValue([profile]);

    const result = await service.list(wsId, toolId);

    // Must NOT throw; entity passes through unmasked (no schema to consult)
    expect(result).toEqual([profile]);
    expect(connectorRegistry.getConnector).not.toHaveBeenCalled();
  });

  // ── DISPATCH ─────────────────────────────────────────────────────────

  it('resolveConfigForDispatch — explicit orphan profileId throws 404', async () => {
    profilesRepo.findOne.mockResolvedValue(null); // profileId not found

    await expect(
      service.resolveConfigForDispatch(wsId, toolId, 'orphan-profile-id'),
    ).rejects.toThrow(new NotFoundError('ToolConfigProfile orphan-profile-id not found'));
  });

  it('resolveConfigForDispatch — cross-tool profileId throws 404', async () => {
    profilesRepo.findOne.mockResolvedValue({
      id: 'prof-other-tool',
      name: 'other',
      config: {},
      tool: { id: 'tool-999', name: 'scanner' },
      workspace: { id: wsId },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await expect(
      service.resolveConfigForDispatch(wsId, toolId, 'prof-other-tool'),
    ).rejects.toThrow(new NotFoundError('ToolConfigProfile prof-other-tool not found'));
  });

  it('resolveConfigForDispatch — cross-workspace profileId throws 404', async () => {
    profilesRepo.findOne.mockResolvedValue({
      id: 'prof-other-ws',
      name: 'other',
      config: {},
      tool: { id: toolId, name: 'nuclei' },
      workspace: { id: 'ws-other' },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await expect(
      service.resolveConfigForDispatch(wsId, toolId, 'prof-other-ws'),
    ).rejects.toThrow(new NotFoundError('ToolConfigProfile prof-other-ws not found'));
  });

  it('resolveConfigForDispatch — default profile branch (no explicit profileId) returns decrypted config', async () => {
    const encrypted = encryptProfile(
      { apiKey: 'secret123', target: 'x.com' },
      ['apiKey'],
      Buffer.alloc(32),
    );
    const profile = mockProfile({
      id: 'prof-001',
      tool: { id: toolId, name: 'nuclei' } as Tool,
      workspace: { id: wsId } as any,
      config: encrypted,
      isDefault: true,
    });
    profilesRepo.findOne.mockResolvedValue(profile);
    toolsRepo.findOne.mockResolvedValue(mockTool);
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    const result = await service.resolveConfigForDispatch(
      wsId,
      toolId,
    );

    expect(result).toEqual({ apiKey: 'secret123', target: 'x.com' });
  });

  it('resolveConfigForDispatch — loads workspace+tool relations and returns decrypted config', async () => {
    const encrypted = encryptProfile(
      { apiKey: 'secret123', target: 'x.com' },
      ['apiKey'],
      Buffer.alloc(32),
    );
    const profile = mockProfile({
      id: 'prof-001',
      tool: { id: toolId, name: 'nuclei' } as Tool,
      workspace: { id: wsId } as any,
      config: encrypted,
      isDefault: true,
    });
    profilesRepo.findOne.mockResolvedValue(profile);
    toolsRepo.findOne.mockResolvedValue(mockTool);
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    const result = await service.resolveConfigForDispatch(
      wsId,
      toolId,
      'prof-001',
    );

    // Explicit-profile branch reads (profile.workspace).id and (profile.tool).id,
    // so findOne must eager-load both relations.
    expect(profilesRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        relations: expect.arrayContaining(['workspace', 'tool']),
      }),
    );
    expect(result).toEqual({ apiKey: 'secret123', target: 'x.com' });
  });

  // ── SECURITY INVARIANT ───────────────────────────────────────────────

  it('secret never appears plain in any returned object', async () => {
    const profile = mockProfile({
      id: 'prof-001',
      config: { apiKey: 'supersecretvalue', target: 'x.com' },
    });
    profilesRepo.find.mockResolvedValue([profile]);
    profilesRepo.findOne.mockResolvedValue(profile);

    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    const listResult = await service.list(wsId, toolId);
    for (const p of listResult) {
      const cfg = p.config;
      expect(cfg.apiKey).not.toBe('supersecretvalue');
    }

    const getResult = await service.getOne(wsId, 'prof-001');
    const cfg = (getResult).config;
    expect(cfg.apiKey).not.toBe('supersecretvalue');
  });

  // ── MASK FORMAT ──────────────────────────────────────────────────────

  it('mask format is ****last4', async () => {
    const profile = mockProfile({
      config: { apiKey: 'abcdef123456', target: 'x.com' },
    });
    profilesRepo.find.mockResolvedValue([profile]);
    (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
      name: 'nuclei', slug: 'nuclei', configSchema: schemaWithPassword,
    });

    const result = await service.list(wsId, toolId);
    const cfg = result[0].config;
    expect(cfg.apiKey).toBe('****3456');
  });

  // ── resolveConfigForJob: defaults < profile < inline config ──

  describe('resolveConfigForJob precedence', () => {
    const withDefaultProfile = (config: Record<string, unknown> | null) => {
      profilesRepo.findOne.mockResolvedValue(
        config ? mockProfile({ id: 'prof-001', config, isDefault: true }) : null,
      );
      toolsRepo.findOne.mockResolvedValue(mockTool);
      (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
        name: 'nuclei', slug: 'nuclei',
        configSchema: { type: 'object', properties: { topPorts: { type: 'string' } } },
      });
    };

    it('lets the profile override the defaults and keeps the defaults it does not set', async () => {
      withDefaultProfile({ topPorts: 'full' });

      expect(
        await service.resolveConfigForJob(wsId, toolId, {
          defaults: { topPorts: '1000', rate: 150 },
        }),
      ).toEqual({ topPorts: 'full', rate: 150 });
    });

    it('uses the defaults when the workspace has no profile', async () => {
      withDefaultProfile(null);

      expect(
        await service.resolveConfigForJob(wsId, toolId, {
          defaults: { topPorts: '1000' },
        }),
      ).toEqual({ topPorts: '1000' });
    });

    it('lets the inline config override the profile', async () => {
      withDefaultProfile({ topPorts: 'full' });

      expect(
        await service.resolveConfigForJob(wsId, toolId, {
          defaults: { topPorts: '1000' },
          config: { topPorts: '100' },
        }),
      ).toEqual({ topPorts: '100' });
    });
  });

  // ── sealJobConfig: job.config is stored with its secrets encrypted ──

  describe('sealJobConfig', () => {
    beforeEach(() => {
      (connectorRegistry.getConnector as jest.Mock).mockReturnValue({
        configSchema: schemaWithPassword,
      });
    });

    it('encrypts the sensitive fields and leaves the rest readable', async () => {
      const sealed = await service.sealJobConfig(wsId, 'nessus', {
        apiKey: 'secret-key',
        target: 'scan-1',
      });

      expect(sealed?.apiKey).toMatch(/^v2:dek:/);
      expect(sealed?.target).toBe('scan-1');
      // resolveConfigForJob opens it again at dispatch
      expect(
        decryptProfile(sealed!, ['apiKey'], Buffer.alloc(32)).apiKey,
      ).toBe('secret-key');
    });

    it('keeps a value that is already encrypted, so sealing twice is harmless', async () => {
      const once = await service.sealJobConfig(wsId, 'nessus', {
        apiKey: 'secret-key',
      });

      const twice = await service.sealJobConfig(wsId, 'nessus', once);

      expect(twice).toBe(once);
    });

    it('returns a config without secrets untouched and never loads the DEK', async () => {
      const config = { target: 'scan-1' };

      expect(await service.sealJobConfig(wsId, 'nessus', config)).toBe(config);
      expect(await service.sealJobConfig(wsId, 'nessus', null)).toBeNull();
      expect(encryptionService.getDEK).not.toHaveBeenCalled();
    });
  });
});

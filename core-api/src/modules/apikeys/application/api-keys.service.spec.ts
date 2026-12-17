import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '../../../common/errors/domain.errors';
import { ApiKey } from '../domain/api-key.aggregate';
import { ApiKeyToken } from '../domain/api-key-token';
import { ApiKeysService } from './api-keys.service';
import type { PermissionDescriber } from './permission-describer.port';
import {
  FakeCatalog,
  FakeMemberPermissions,
  FakeOwners,
  InMemoryApiKeyRepository,
} from './api-key.testing';

const WORKSPACE = 'ws-1';
const NOW = new Date('2026-06-01T12:00:00Z');
const CATALOG = [
  'asset.read',
  'asset.write',
  'target.read',
  'target.write',
  'workspace.read',
  'workspace.write',
  'apikey.write',
  'apikey.manage',
  'member.write',
];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Answers `<lang>:<key>` and records what it was asked, so a spec sees the language and the keys. */
class FakeDescriber implements PermissionDescriber {
  readonly calls: { keys: string[]; lang: string }[] = [];

  describe(keys: string[], lang: string): Record<string, string> {
    this.calls.push({ keys, lang });
    return Object.fromEntries(keys.map((key) => [key, `${lang}:${key}`]));
  }
}

function setup() {
  const repo = new InMemoryApiKeyRepository();
  const members = new FakeMemberPermissions();
  const owners = new FakeOwners();
  const describer = new FakeDescriber();
  const service = new ApiKeysService(
    repo,
    members,
    new FakeCatalog(CATALOG),
    owners,
    describer,
  );
  const alice = members.add(WORKSPACE, 'alice', [
    'asset.write',
    'target.read',
    'apikey.write',
  ]);
  const bob = members.add(WORKSPACE, 'bob', ['asset.read', 'apikey.write']);
  const admin = members.add(WORKSPACE, 'admin', ['*']);
  owners.add('alice', { image: 'alice.png' });
  owners.add('bob');
  owners.add('admin');
  return { repo, members, owners, describer, service, alice, bob, admin };
}

describe('ApiKeysService', () => {
  describe('issue', () => {
    it('returns the plaintext token once and a view without any secret', async () => {
      const { service, repo } = setup();

      const result = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'CI', scopes: ['asset.read', 'target.read'] },
        NOW,
      );

      expect(result.token).toMatch(/^oasm_[0-9A-Za-z]{12}_[0-9A-Za-z]{43}$/);
      expect(result.apiKey).toMatchObject({
        name: 'CI',
        publicId: ApiKeyToken.parse(result.token)?.publicId,
        scopes: ['asset.read', 'target.read'],
        effectiveScopes: ['asset.read', 'target.read'],
        isDegraded: false,
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        disabledAt: null,
        owner: { id: 'alice', name: 'User alice', image: 'alice.png' },
      });
      const json = JSON.stringify(result.apiKey);
      expect(json).not.toContain(result.token);
      expect(json).not.toContain('secretHash');
      expect(json).not.toContain(repo.keys.get(result.apiKey.id)!.secretHash);
    });

    it('stores only the hash of the token', async () => {
      const { service, repo } = setup();

      const { token, apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'CI', preset: 'read' },
        NOW,
      );

      const stored = repo.keys.get(apiKey.id)!;
      expect(stored.secretHash).toBe(ApiKeyToken.parse(token)!.hash());
      expect(JSON.stringify(stored.snapshot())).not.toContain(token);
      expect(stored.ownerUserId).toBe('alice');
      expect(stored.workspaceId).toBe(WORKSPACE);
    });

    it('expands a preset against the owner current permissions', async () => {
      const { service } = setup();

      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'read only', preset: 'read' },
        NOW,
      );

      expect(apiKey.scopes).toEqual(['asset.read', 'target.read']);
    });

    it('never expires when no expiry is given and honours one within a year', async () => {
      const { service } = setup();
      const expiresAt = new Date(NOW.getTime() + 30 * DAY_MS);

      const forever = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'forever', preset: 'read' },
        NOW,
      );
      const limited = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'limited', preset: 'read', expiresAt },
        NOW,
      );

      expect(forever.apiKey.expiresAt).toBeNull();
      expect(limited.apiKey.expiresAt).toEqual(expiresAt);
    });

    it('rejects an expiry beyond 365 days', async () => {
      const { service } = setup();

      await expect(
        service.issue(
          WORKSPACE,
          'alice',
          {
            name: 'far',
            preset: 'read',
            expiresAt: new Date(NOW.getTime() + 366 * DAY_MS),
          },
          NOW,
        ),
      ).rejects.toThrow(new InvalidInputError('Expiry must be within 365 days'));
    });

    it('rejects scopes the owner does not hold', async () => {
      const { service, repo } = setup();

      await expect(
        service.issue(
          WORKSPACE,
          'bob',
          { name: 'too much', scopes: ['asset.write'] },
          NOW,
        ),
      ).rejects.toThrow(
        new InvalidInputError(
          'API key scopes exceed your permissions. Missing: asset.write',
        ),
      );
      expect(repo.keys.size).toBe(0);
    });

    it('rejects a scope an API key may never hold even for a wildcard owner', async () => {
      const { service } = setup();

      await expect(
        service.issue(
          WORKSPACE,
          'admin',
          { name: 'admin key', scopes: ['apikey.write'] },
          NOW,
        ),
      ).rejects.toThrow(
        new InvalidInputError('API key scope not allowed: apikey.write'),
      );
    });

    it('rejects a scope outside the catalog', async () => {
      const { service } = setup();

      await expect(
        service.issue(
          WORKSPACE,
          'admin',
          { name: 'x', scopes: ['bogus.read'] },
          NOW,
        ),
      ).rejects.toThrow(new InvalidInputError('Unknown API key scope: bogus.read'));
    });

    it('requires exactly one of preset and scopes', async () => {
      const { service } = setup();

      await expect(
        service.issue(
          WORKSPACE,
          'alice',
          { name: 'both', preset: 'read', scopes: ['asset.read'] },
          NOW,
        ),
      ).rejects.toThrow(InvalidInputError);
    });

    describe('key limit', () => {
      const fill = async (
        service: ApiKeysService,
        userId = 'alice',
        count = 25,
        expiresAt?: Date,
      ) => {
        const ids: string[] = [];
        for (let i = 0; i < count; i += 1) {
          const { apiKey } = await service.issue(
            WORKSPACE,
            userId,
            { name: `key ${i}`, preset: 'read', expiresAt },
            NOW,
          );
          ids.push(apiKey.id);
        }
        return ids;
      };
      const issueOne = (service: ApiKeysService, now = NOW) =>
        service.issue(WORKSPACE, 'alice', { name: 'one more', preset: 'read' }, now);
      const refusal = new InvalidInputError('API key limit reached');

      it('refuses a 26th key', async () => {
        const { service } = setup();
        await fill(service);

        await expect(issueOne(service)).rejects.toThrow(refusal);
      });

      it('counts disabled keys, so disabling one frees nothing', async () => {
        const { service } = setup();
        const ids = await fill(service);
        await service.disableMany(WORKSPACE, 'alice', [ids[0]], NOW);

        await expect(issueOne(service)).rejects.toThrow(refusal);
      });

      it('lets a disabled key be enabled at the cap: enabling never needs a check', async () => {
        const { service } = setup();
        const ids = await fill(service);
        await service.disableMany(WORKSPACE, 'alice', [ids[0]], NOW);

        const result = await service.enableMany(WORKSPACE, 'alice', [ids[0]], NOW);

        expect(result.count).toBe(1);
      });

      it('frees the slot of a deleted key, disabled or not', async () => {
        const { service } = setup();
        const ids = await fill(service);
        await service.disableMany(WORKSPACE, 'alice', [ids[1]], NOW);
        await service.deleteMany(WORKSPACE, 'alice', [ids[0]]);

        await expect(issueOne(service)).resolves.toBeDefined();
        await expect(issueOne(service)).rejects.toThrow(refusal);
        await service.deleteMany(WORKSPACE, 'alice', [ids[1]]);
        await expect(issueOne(service)).resolves.toBeDefined();
      });

      it('frees the slot of an expired key', async () => {
        const { service } = setup();
        const expiresAt = new Date(NOW.getTime() + DAY_MS);
        await fill(service, 'alice', 1, expiresAt);
        await fill(service, 'alice', 24);
        await expect(issueOne(service)).rejects.toThrow(refusal);

        await expect(
          issueOne(service, new Date(expiresAt.getTime() + 1)),
        ).resolves.toBeDefined();
      });

      it('counts per member: another member is not held back by a full one', async () => {
        const { service } = setup();
        await fill(service);

        await expect(
          service.issue(WORKSPACE, 'bob', { name: 'bobs', preset: 'read' }, NOW),
        ).resolves.toBeDefined();
      });
    });

    it('never lets parallel issues overshoot the limit', async () => {
      const { service, repo } = setup();

      const results = await Promise.allSettled(
        Array.from({ length: 40 }, (_, i) =>
          service.issue(WORKSPACE, 'alice', { name: `race ${i}`, preset: 'read' }, NOW),
        ),
      );

      const issued = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(issued).toHaveLength(25);
      expect(refused).toHaveLength(15);
      for (const { reason } of refused) {
        expect(reason).toEqual(new InvalidInputError('API key limit reached'));
      }
      expect(repo.keys.size).toBe(25);
    });

    it('keeps the lock per member: parallel issues of two members do not block each other', async () => {
      const { service, repo } = setup();

      await Promise.all([
        ...Array.from({ length: 25 }, (_, i) =>
          service.issue(WORKSPACE, 'alice', { name: `a${i}`, preset: 'read' }, NOW),
        ),
        ...Array.from({ length: 25 }, (_, i) =>
          service.issue(WORKSPACE, 'bob', { name: `b${i}`, preset: 'read' }, NOW),
        ),
      ]);

      expect(repo.keys.size).toBe(50);
    });

    it('counts the limit per member, not per workspace', async () => {
      const { service } = setup();
      for (let i = 0; i < 25; i += 1) {
        await service.issue(WORKSPACE, 'alice', { name: `a${i}`, preset: 'read' }, NOW);
      }

      await expect(
        service.issue(WORKSPACE, 'bob', { name: 'b', preset: 'read' }, NOW),
      ).resolves.toBeDefined();
    });

    it('rejects a caller who is not a member of the workspace', async () => {
      const { service } = setup();

      await expect(
        service.issue(WORKSPACE, 'stranger', { name: 'x', preset: 'read' }, NOW),
      ).rejects.toThrow(new NotFoundError('Workspace member not found'));
    });
  });

  describe('lastChars', () => {
    it('is on every producer and equals the tail of the issued token', async () => {
      const { service } = setup();
      const issued = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'write' }, NOW);
      const id = issued.apiKey.id;
      const tail = issued.token.slice(-3);

      const views = [
        issued.apiKey,
        (await service.listOwn(WORKSPACE, 'alice', NOW))[0],
        await service.get(WORKSPACE, 'alice', id, NOW),
        (await service.listWorkspace(WORKSPACE, { page: 1, limit: 10 }, NOW)).data[0],
        (await service.update(WORKSPACE, 'alice', id, { name: 'renamed' }, NOW)).apiKey,
      ];

      expect(views.map((view) => view.lastChars)).toEqual(Array(5).fill(tail));
    });

    it('is stored with the key, and a read view never carries the secret, hash or token', async () => {
      const { service, repo } = setup();
      const { token, apiKey } = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);
      const secret = token.split('_')[2];

      expect(repo.keys.get(apiKey.id)?.lastChars).toBe(token.slice(-3));
      const reads = [
        await service.listOwn(WORKSPACE, 'alice', NOW),
        await service.get(WORKSPACE, 'alice', apiKey.id, NOW),
        await service.listWorkspace(WORKSPACE, { page: 1, limit: 10 }, NOW),
      ].map((view) => JSON.stringify(view));
      for (const json of reads) {
        expect(json).toContain(apiKey.publicId);
        expect(json).toContain(token.slice(-3));
        expect(json).not.toContain(secret);
        expect(json).not.toContain(token);
        expect(json).not.toContain(repo.keys.get(apiKey.id)!.secretHash);
        expect(json).not.toContain('secretHash');
      }
    });

    it('has the full token only in the issue result', async () => {
      const { service } = setup();

      const result = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);

      expect(result.token).toMatch(/^oasm_[0-9A-Za-z]{12}_[0-9A-Za-z]{43}$/);
      expect(JSON.stringify(result.apiKey)).not.toContain(result.token);
      expect(JSON.stringify(result.apiKey)).not.toContain(result.token.split('_')[2]);
    });
  });

  describe('permissionType', () => {
    it('is on every producer: issue, listOwn, get, listWorkspace and update', async () => {
      const { service } = setup();
      const issued = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'write' }, NOW);
      const id = issued.apiKey.id;

      const views = [
        issued.apiKey,
        (await service.listOwn(WORKSPACE, 'alice', NOW))[0],
        await service.get(WORKSPACE, 'alice', id, NOW),
        (await service.listWorkspace(WORKSPACE, { page: 1, limit: 10 }, NOW)).data[0],
        (await service.update(WORKSPACE, 'alice', id, { name: 'renamed' }, NOW)).apiKey,
      ];

      expect(views.map((view) => view.permissionType)).toEqual(Array(5).fill('all'));
    });

    it('infers read, all and custom from the stored scopes', async () => {
      const { service } = setup();
      await service.issue(WORKSPACE, 'alice', { name: 'r', preset: 'read' }, NOW);
      await service.issue(WORKSPACE, 'alice', { name: 'w', preset: 'write' }, NOW);
      await service.issue(WORKSPACE, 'alice', { name: 'c', scopes: ['asset.write'] }, NOW);

      const byName = Object.fromEntries(
        (await service.listOwn(WORKSPACE, 'alice', NOW)).map((key) => [key.name, key.permissionType]),
      );

      expect(byName).toEqual({ r: 'read', w: 'all', c: 'custom' });
    });

    it('uses the owner permissions now: an all key turns custom once the owner gains one', async () => {
      const { service, members } = setup();
      await service.issue(WORKSPACE, 'alice', { name: 'w', preset: 'write' }, NOW);

      members.add(WORKSPACE, 'alice', ['asset.write', 'target.write', 'apikey.write']);
      const [key] = await service.listOwn(WORKSPACE, 'alice', NOW);

      expect(key.scopes).toEqual(['asset.write', 'target.read']);
      expect(key.permissionType).toBe('custom');
    });

    it('classifies a key of another member by that member, in the workspace list', async () => {
      const { service } = setup();
      await service.issue(WORKSPACE, 'admin', { name: 'b', preset: 'write' }, NOW);

      const page = await service.listWorkspace(WORKSPACE, { page: 1, limit: 10 }, NOW);

      expect(page.data[0].permissionType).toBe('all');
    });
  });

  describe('listOwn', () => {
    it('lists only the keys of the caller in the workspace, disabled ones included', async () => {
      const { service } = setup();
      const mine = await service.issue(WORKSPACE, 'alice', { name: 'mine', preset: 'read' }, NOW);
      const old = await service.issue(WORKSPACE, 'alice', { name: 'old', preset: 'read' }, NOW);
      await service.disableMany(WORKSPACE, 'alice', [old.apiKey.id], NOW);
      await service.issue(WORKSPACE, 'bob', { name: 'bobs', preset: 'read' }, NOW);

      const keys = await service.listOwn(WORKSPACE, 'alice', NOW);

      expect(keys.map((key) => key.id).sort()).toEqual(
        [mine.apiKey.id, old.apiKey.id].sort(),
      );
      expect(keys.find((key) => key.id === old.apiKey.id)?.status).toBe('disabled');
    });

    it('shows effective scopes from the owner permissions right now', async () => {
      const { service, members } = setup();
      await service.issue(
        WORKSPACE,
        'alice',
        { name: 'rw', scopes: ['asset.write', 'target.read'] },
        NOW,
      );

      // Alice drops from asset.write to asset.read and loses target.read
      members.add(WORKSPACE, 'alice', ['asset.read', 'apikey.write']);
      const [degraded] = await service.listOwn(WORKSPACE, 'alice', NOW);

      expect(degraded.scopes).toEqual(['asset.write', 'target.read']);
      expect(degraded.effectiveScopes).toEqual(['asset.read']);
      expect(degraded.isDegraded).toBe(true);

      // Permissions come back: the key recovers, never beyond what it was granted
      members.add(WORKSPACE, 'alice', ['*']);
      const [recovered] = await service.listOwn(WORKSPACE, 'alice', NOW);

      expect(recovered.effectiveScopes).toEqual(['asset.write', 'target.read']);
      expect(recovered.isDegraded).toBe(false);
    });

    it('has no effective scopes once the owner lost everything', async () => {
      const { service, members } = setup();
      await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);
      members.add(WORKSPACE, 'alice', ['apikey.write']);

      const [key] = await service.listOwn(WORKSPACE, 'alice', NOW);

      expect(key.effectiveScopes).toEqual([]);
      expect(key.isDegraded).toBe(true);
      expect(key.status).toBe('active');
    });
  });

  describe('listWorkspace', () => {
    it('lists the keys of every member with their owner and effective scopes', async () => {
      const { service, members } = setup();
      await service.issue(WORKSPACE, 'alice', { name: 'a', preset: 'read' }, NOW);
      await service.issue(WORKSPACE, 'bob', { name: 'b', preset: 'read' }, NOW);
      members.add(WORKSPACE, 'bob', ['apikey.write']);

      const page = await service.listWorkspace(WORKSPACE, { page: 1, limit: 10 }, NOW);

      expect(page.total).toBe(2);
      const byName = Object.fromEntries(page.data.map((key) => [key.name, key]));
      expect(byName.a.owner).toEqual({ id: 'alice', name: 'User alice', image: 'alice.png' });
      expect(byName.a.isDegraded).toBe(false);
      expect(byName.b.effectiveScopes).toEqual([]);
      expect(byName.b.isDegraded).toBe(true);
    });

    it('filters by member and paginates', async () => {
      const { service, alice } = setup();
      for (let i = 0; i < 3; i += 1) {
        await service.issue(WORKSPACE, 'alice', { name: `a${i}`, preset: 'read' }, NOW);
      }
      await service.issue(WORKSPACE, 'bob', { name: 'b', preset: 'read' }, NOW);

      const page = await service.listWorkspace(
        WORKSPACE,
        { page: 2, limit: 2, memberId: alice.memberId },
        NOW,
      );

      expect(page).toMatchObject({ total: 3, page: 2, limit: 2 });
      expect(page.data).toHaveLength(1);
    });

    describe('search and status filters', () => {
      const HOUR_MS = 60 * 60 * 1000;

      /** deploy (alice, active), Staging_CI (alice, expired), cleanup (bob, disabled), docs (bob, active). */
      async function seedKeys() {
        const ctx = setup();
        const { service, repo } = ctx;
        const issue = (userId: string, name: string, expiresAt?: Date) =>
          service.issue(WORKSPACE, userId, { name, preset: 'read', expiresAt }, NOW);
        const deploy = await issue('alice', 'deploy');
        const staging = await issue('alice', 'Staging_CI', new Date(NOW.getTime() + HOUR_MS));
        const cleanup = await issue('bob', 'cleanup');
        const docs = await issue('bob', 'docs');
        await service.disableMany(WORKSPACE, 'bob', [cleanup.apiKey.id], NOW);
        const later = new Date(NOW.getTime() + 2 * HOUR_MS);
        return { ...ctx, repo, later, deploy, staging, cleanup, docs };
      }

      const names = (page: { data: { name: string }[] }) =>
        page.data.map((key) => key.name).sort();

      it('matches the name case-insensitively', async () => {
        const { service, later } = await seedKeys();

        const page = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, search: 'STAGING' },
          later,
        );

        expect(names(page)).toEqual(['Staging_CI']);
        expect(page.total).toBe(1);
      });

      it('matches the public id too', async () => {
        const { service, docs, later } = await seedKeys();

        const page = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, search: docs.apiKey.publicId.slice(0, 6).toLowerCase() },
          later,
        );

        expect(names(page)).toEqual(['docs']);
      });

      it('takes LIKE wildcards literally', async () => {
        const { service, later } = await seedKeys();
        const search = (term: string) =>
          service.listWorkspace(WORKSPACE, { page: 1, limit: 10, search: term }, later);

        expect((await search('%')).total).toBe(0);
        expect((await search('_')).total).toBe(1);
        expect(names(await search('g_c'))).toEqual(['Staging_CI']);
        expect((await search('s_aging')).total).toBe(0);
      });

      it('treats a blank search as no filter', async () => {
        const { service, later } = await seedKeys();

        const page = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, search: '' },
          later,
        );

        expect(page.total).toBe(4);
      });

      it.each([
        ['active', ['deploy', 'docs']],
        ['expired', ['Staging_CI']],
        ['disabled', ['cleanup']],
      ] as const)('lists only the %s keys, judged at the time of the request', async (status, expected) => {
        const { service, later } = await seedKeys();

        const page = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, status },
          later,
        );

        expect(names(page)).toEqual([...expected]);
        expect(page.total).toBe(expected.length);
        expect(page.data.every((key) => key.status === status)).toBe(true);
      });

      it('sees the same key as active before its expiry', async () => {
        const { service } = await seedKeys();

        const page = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, status: 'active' },
          NOW,
        );

        expect(names(page)).toEqual(['Staging_CI', 'deploy', 'docs']);
      });

      it('counts a key disabled after it expired as expired only: expired wins', async () => {
        const { service, staging, later } = await seedKeys();
        await service.disableMany(WORKSPACE, 'alice', [staging.apiKey.id], later);

        const expired = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, status: 'expired' },
          later,
        );
        const disabled = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, status: 'disabled' },
          later,
        );

        expect(names(expired)).toEqual(['Staging_CI']);
        expect(names(disabled)).toEqual(['cleanup']);
      });

      it('combines search, status and member, and total follows the filter', async () => {
        const { service, alice, bob, later } = await seedKeys();

        const mixed = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, search: 'c', status: 'active', memberId: bob.memberId },
          later,
        );
        const none = await service.listWorkspace(
          WORKSPACE,
          { page: 1, limit: 10, search: 'deploy', status: 'active', memberId: bob.memberId },
          later,
        );
        const paged = await service.listWorkspace(
          WORKSPACE,
          { page: 2, limit: 1, status: 'active', memberId: alice.memberId },
          later,
        );

        expect(names(mixed)).toEqual(['docs']);
        expect(none).toMatchObject({ total: 0, data: [] });
        expect(paged).toMatchObject({ total: 1, page: 2, data: [] });
      });

      it('hands the repository the filter object with the request time', async () => {
        const { service, repo, later } = await seedKeys();
        const spy = jest.spyOn(repo, 'listByWorkspace');

        await service.listWorkspace(
          WORKSPACE,
          { page: 2, limit: 5, memberId: 'm-1', search: 'ci', status: 'expired' },
          later,
        );

        expect(spy).toHaveBeenCalledWith(
          WORKSPACE,
          { page: 2, limit: 5 },
          { memberId: 'm-1', search: 'ci', status: 'expired', now: later },
        );
      });
    });
  });

  describe('get', () => {
    it('returns your own key', async () => {
      const { service } = setup();
      const { apiKey } = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);

      await expect(service.get(WORKSPACE, 'alice', apiKey.id, NOW)).resolves.toMatchObject({
        id: apiKey.id,
      });
    });

    it("answers 404 for someone else's key without apikey.manage", async () => {
      const { service } = setup();
      const { apiKey } = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);

      await expect(service.get(WORKSPACE, 'bob', apiKey.id, NOW)).rejects.toThrow(
        new NotFoundError('API key not found'),
      );
    });

    it("returns someone else's key to a holder of apikey.manage", async () => {
      const { service, members } = setup();
      const { apiKey } = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);
      members.add(WORKSPACE, 'bob', ['apikey.write', 'apikey.manage']);

      await expect(service.get(WORKSPACE, 'bob', apiKey.id, NOW)).resolves.toMatchObject({
        id: apiKey.id,
        owner: { id: 'alice' },
      });
    });

    it('answers 404 for a key of another workspace and for an unknown id', async () => {
      const { service, members } = setup();
      const { apiKey } = await service.issue(WORKSPACE, 'alice', { name: 'k', preset: 'read' }, NOW);
      members.add('ws-2', 'admin', ['*']);

      await expect(service.get('ws-2', 'admin', apiKey.id, NOW)).rejects.toThrow(
        new NotFoundError('API key not found'),
      );
      await expect(service.get(WORKSPACE, 'alice', 'missing', NOW)).rejects.toThrow(
        new NotFoundError('API key not found'),
      );
    });
  });

  /** Runs `during` once, right after the next `findById` hands out its (soon stale) copy. */
  function raceAfterNextLoad(
    repo: InMemoryApiKeyRepository,
    during: (workspaceId: string, id: string) => Promise<unknown>,
  ): void {
    const load = repo.findById.bind(repo);
    jest.spyOn(repo, 'findById').mockImplementationOnce(async (workspaceId, id) => {
      const stale = await load(workspaceId, id);
      await during(workspaceId, id);
      return stale;
    });
  }

  async function issueRead(service: ApiKeysService, userId = 'alice', name = 'k') {
    return (await service.issue(WORKSPACE, userId, { name, preset: 'read' }, NOW)).apiKey;
  }

  /** Runs `during` once, right after the next `findByIds` hands out its (soon stale) copies. */
  function raceAfterNextLoadMany(
    repo: InMemoryApiKeyRepository,
    during: (workspaceId: string, ids: string[]) => Promise<unknown>,
  ): void {
    const load = repo.findByIds.bind(repo);
    jest.spyOn(repo, 'findByIds').mockImplementationOnce(async (workspaceId, ids) => {
      const stale = await load(workspaceId, ids);
      await during(workspaceId, ids);
      return stale;
    });
  }

  const idsOf = (views: { id: string }[]) => views.map((view) => view.id);
  const NOT_FOUND = new NotFoundError('API key not found');
  const EXPIRED = new ConflictError('An expired API key cannot be enabled');
  const BAD_IDS = new InvalidInputError('Provide between 1 and 100 distinct API key ids');

  describe('disableMany', () => {
    it('disables your own keys at once and records who and when', async () => {
      const { service, repo } = setup();
      const [one, two] = [await issueRead(service, 'alice', 'one'), await issueRead(service, 'alice', 'two')];
      const later = new Date(NOW.getTime() + 1000);

      const result = await service.disableMany(WORKSPACE, 'alice', [one.id, two.id], later);

      expect(result.count).toBe(2);
      expect(result.keys).toEqual([
        { id: one.id, publicId: one.publicId, name: 'one' },
        { id: two.id, publicId: two.publicId, name: 'two' },
      ]);
      for (const key of [one, two]) {
        const stored = repo.keys.get(key.id)!;
        expect(stored.status(later)).toBe('disabled');
        expect(stored.disabledAt).toEqual(later);
        expect(stored.disabledByUserId).toBe('alice');
      }
    });

    it('works for a list of one, which is what the row menu sends', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      const result = await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);

      expect(result.count).toBe(1);
      expect(repo.keys.get(apiKey.id)?.isActive(NOW)).toBe(false);
    });

    it("lets a holder of apikey.manage disable other members' keys, mixed with their own", async () => {
      const { service, repo } = setup();
      const theirs = await issueRead(service, 'alice', 'theirs');
      const bobs = await issueRead(service, 'bob', 'bobs');
      const own = await issueRead(service, 'admin', 'own');

      const result = await service.disableMany(WORKSPACE, 'admin', [theirs.id, bobs.id, own.id], NOW);

      expect(result.count).toBe(3);
      expect([theirs, bobs, own].map((key) => repo.keys.get(key.id)?.disabledByUserId)).toEqual([
        'admin',
        'admin',
        'admin',
      ]);
    });

    it('is all or nothing: one key of someone else (no apikey.manage) is 404 and even your own stay enabled', async () => {
      const { service, repo } = setup();
      const mine = await issueRead(service, 'bob', 'mine');
      const theirs = await issueRead(service, 'alice', 'theirs');

      await expect(
        service.disableMany(WORKSPACE, 'bob', [mine.id, theirs.id], NOW),
      ).rejects.toThrow(NOT_FOUND);

      expect(repo.keys.get(mine.id)?.isActive(NOW)).toBe(true);
      expect(repo.keys.get(theirs.id)?.isActive(NOW)).toBe(true);
      expect(repo.disableAttempts).toEqual([]);
    });

    it('is all or nothing: one unknown id is 404 for the whole request', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(
        service.disableMany(WORKSPACE, 'alice', [apiKey.id, 'missing'], NOW),
      ).rejects.toThrow(NOT_FOUND);

      expect(repo.keys.get(apiKey.id)?.isActive(NOW)).toBe(true);
      expect(repo.disableAttempts).toEqual([]);
    });

    it('answers 404 for a key of another workspace, even to a holder of apikey.manage there', async () => {
      const { service, members, repo } = setup();
      const apiKey = await issueRead(service);
      members.add('ws-2', 'admin', ['*']);

      await expect(service.disableMany('ws-2', 'admin', [apiKey.id], NOW)).rejects.toThrow(NOT_FOUND);
      expect(repo.keys.get(apiKey.id)?.isActive(NOW)).toBe(true);
    });

    it('answers 404 to a caller who is not a member, and changes nothing', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(service.disableMany(WORKSPACE, 'stranger', [apiKey.id], NOW)).rejects.toThrow(
        new NotFoundError('Workspace member not found'),
      );
      expect(repo.disableAttempts).toEqual([]);
    });

    it('counts only the keys it changed: an already disabled key is a no-op', async () => {
      const { service, repo } = setup();
      const first = await issueRead(service, 'alice', 'first');
      const second = await issueRead(service, 'alice', 'second');
      const firstAt = new Date(NOW.getTime() + 1000);
      await service.disableMany(WORKSPACE, 'alice', [first.id], firstAt);

      const result = await service.disableMany(
        WORKSPACE,
        'admin',
        [first.id, second.id],
        new Date(NOW.getTime() + 9000),
      );

      expect(result.count).toBe(1);
      expect(idsOf(result.keys)).toEqual([second.id]);
      expect(repo.keys.get(first.id)?.disabledAt).toEqual(firstAt);
      expect(repo.keys.get(first.id)?.disabledByUserId).toBe('alice');
    });

    it('is idempotent: repeating it counts 0 and returns no keys', async () => {
      const { service } = setup();
      const apiKey = await issueRead(service);
      await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);

      const again = await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);

      expect(again).toEqual({ count: 0, keys: [] });
    });

    it('disables an expired key: it gets disabledAt and stays expired', async () => {
      const { service, repo } = setup();
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );
      const later = new Date(expiresAt.getTime() + 1);

      const result = await service.disableMany(WORKSPACE, 'alice', [apiKey.id], later);

      expect(result.count).toBe(1);
      expect(repo.keys.get(apiKey.id)?.status(later)).toBe('expired');
      expect(repo.keys.get(apiKey.id)?.disabledAt).toEqual(later);
    });

    it('is one repository write for the whole list', async () => {
      const { service, repo } = setup();
      const spy = jest.spyOn(repo, 'setDisabledMany');
      const [one, two] = [await issueRead(service, 'alice', 'one'), await issueRead(service, 'alice', 'two')];

      await service.disableMany(WORKSPACE, 'alice', [one.id, two.id], NOW);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(WORKSPACE, [one.id, two.id], {
        disabled: true,
        byUserId: 'alice',
        at: NOW,
      });
    });

    it('does not count a key that another request deleted after the load, and the rest still change', async () => {
      const { service, repo } = setup();
      const [one, two] = [await issueRead(service, 'alice', 'one'), await issueRead(service, 'alice', 'two')];
      raceAfterNextLoadMany(repo, (workspaceId, ids) => repo.deleteMany(workspaceId, [ids[0]]));

      const result = await service.disableMany(WORKSPACE, 'alice', [one.id, two.id], NOW);

      expect(result.count).toBe(1);
      expect(idsOf(result.keys)).toEqual([two.id]);
    });

    it('disables a key that another request enabled after the load (stale copy shows disabled)', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);
      await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);
      const later = new Date(NOW.getTime() + 1000);
      raceAfterNextLoadMany(repo, (workspaceId, ids) =>
        repo.setDisabledMany(workspaceId, ids, { disabled: false, at: NOW }),
      );

      const result = await service.disableMany(WORKSPACE, 'alice', [apiKey.id], later);

      expect(result.count).toBe(1);
      expect(repo.keys.get(apiKey.id)?.disabledAt).toEqual(later);
    });

    it.each([
      ['an empty list', () => []],
      ['a duplicated id', () => ['a', 'b', 'a']],
      ['101 ids', () => Array.from({ length: 101 }, (_, index) => `id-${index}`)],
    ])('refuses %s before touching anything', async (_label, ids) => {
      const { service, repo } = setup();
      const spy = jest.spyOn(repo, 'findByIds');

      await expect(service.disableMany(WORKSPACE, 'alice', ids(), NOW)).rejects.toThrow(BAD_IDS);

      expect(spy).not.toHaveBeenCalled();
      expect(repo.disableAttempts).toEqual([]);
    });

    it('accepts exactly 100 ids', async () => {
      const { service } = setup();
      const ids = Array.from({ length: 100 }, (_, index) => `id-${index}`);

      // They are unknown, so 404: the list itself was accepted
      await expect(service.disableMany(WORKSPACE, 'alice', ids, NOW)).rejects.toThrow(NOT_FOUND);
    });
  });

  describe('enableMany', () => {
    async function disabledKeys(service: ApiKeysService, names = ['one', 'two']) {
      const keys = [];
      for (const name of names) keys.push(await issueRead(service, 'alice', name));
      await service.disableMany(WORKSPACE, 'alice', idsOf(keys), NOW);
      return keys;
    }

    it('enables disabled keys at once and clears who and when', async () => {
      const { service, repo } = setup();
      const keys = await disabledKeys(service);
      const later = new Date(NOW.getTime() + 1000);

      const result = await service.enableMany(WORKSPACE, 'alice', idsOf(keys), later);

      expect(result.count).toBe(2);
      expect(result.keys).toEqual(
        keys.map((key) => ({ id: key.id, publicId: key.publicId, name: key.name })),
      );
      for (const key of keys) {
        expect(repo.keys.get(key.id)?.disabledAt).toBeNull();
        expect(repo.keys.get(key.id)?.disabledByUserId).toBeNull();
        expect(repo.keys.get(key.id)?.isActive(later)).toBe(true);
      }
    });

    it('works for a list of one', async () => {
      const { service, repo } = setup();
      const [key] = await disabledKeys(service, ['one']);

      const result = await service.enableMany(WORKSPACE, 'alice', [key.id], NOW);

      expect(result.count).toBe(1);
      expect(repo.keys.get(key.id)?.isActive(NOW)).toBe(true);
    });

    it("lets a holder of apikey.manage enable other members' keys", async () => {
      const { service, repo } = setup();
      const keys = await disabledKeys(service);

      const result = await service.enableMany(WORKSPACE, 'admin', idsOf(keys), NOW);

      expect(result.count).toBe(2);
      expect(repo.keys.get(keys[0].id)?.disabledAt).toBeNull();
    });

    it('is all or nothing: one key of someone else (no apikey.manage) is 404 for the whole request', async () => {
      const { service, repo } = setup();
      const mine = await issueRead(service, 'bob', 'mine');
      await service.disableMany(WORKSPACE, 'bob', [mine.id], NOW);
      const [theirs] = await disabledKeys(service, ['theirs']);

      await expect(
        service.enableMany(WORKSPACE, 'bob', [mine.id, theirs.id], NOW),
      ).rejects.toThrow(NOT_FOUND);

      expect(repo.keys.get(mine.id)?.disabledAt).toEqual(NOW);
      expect(repo.keys.get(theirs.id)?.disabledAt).toEqual(NOW);
    });

    it('is all or nothing: one unknown id is 404 for the whole request', async () => {
      const { service, repo } = setup();
      const [key] = await disabledKeys(service, ['one']);
      repo.disableAttempts.length = 0;

      await expect(service.enableMany(WORKSPACE, 'alice', [key.id, 'missing'], NOW)).rejects.toThrow(
        NOT_FOUND,
      );

      expect(repo.disableAttempts).toEqual([]);
      expect(repo.keys.get(key.id)?.disabledAt).toEqual(NOW);
    });

    it('is all or nothing: one expired key is 409 for the whole request, and nothing is enabled', async () => {
      const { service, repo } = setup();
      const [key] = await disabledKeys(service, ['fine']);
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey: dying } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'dying', preset: 'read', expiresAt },
        NOW,
      );
      await service.disableMany(WORKSPACE, 'alice', [dying.id], NOW);
      const later = new Date(expiresAt.getTime() + 1);
      repo.disableAttempts.length = 0;

      await expect(
        service.enableMany(WORKSPACE, 'alice', [key.id, dying.id], later),
      ).rejects.toThrow(EXPIRED);

      expect(repo.disableAttempts).toEqual([]);
      expect(repo.keys.get(key.id)?.disabledAt).toEqual(NOW);
      expect(repo.keys.get(dying.id)?.disabledAt).toEqual(NOW);
    });

    it('refuses an expired key that is not disabled too', async () => {
      const { service } = setup();
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );

      await expect(
        service.enableMany(WORKSPACE, 'alice', [apiKey.id], new Date(expiresAt.getTime() + 1)),
      ).rejects.toThrow(EXPIRED);
    });

    it('reports a key that is hidden from the caller as 404 before it reports an expired one as 409', async () => {
      const { service } = setup();
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey: expired } = await service.issue(
        WORKSPACE,
        'bob',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );
      const [hidden] = await disabledKeys(service, ['hidden']);

      await expect(
        service.enableMany(WORKSPACE, 'bob', [expired.id, hidden.id], new Date(expiresAt.getTime() + 1)),
      ).rejects.toThrow(NOT_FOUND);
    });

    it('counts only the keys it changed: an enabled key is a no-op', async () => {
      const { service } = setup();
      const [disabled] = await disabledKeys(service, ['disabled']);
      const enabled = await issueRead(service, 'alice', 'enabled');

      const result = await service.enableMany(WORKSPACE, 'alice', [disabled.id, enabled.id], NOW);

      expect(result.count).toBe(1);
      expect(idsOf(result.keys)).toEqual([disabled.id]);
    });

    it('is idempotent: repeating it counts 0 and returns no keys', async () => {
      const { service } = setup();
      const keys = await disabledKeys(service);
      await service.enableMany(WORKSPACE, 'alice', idsOf(keys), NOW);

      const again = await service.enableMany(WORKSPACE, 'alice', idsOf(keys), NOW);

      expect(again).toEqual({ count: 0, keys: [] });
    });

    it('does not count a key that another request deleted after the load', async () => {
      const { service, repo } = setup();
      const keys = await disabledKeys(service);
      raceAfterNextLoadMany(repo, (workspaceId, ids) => repo.deleteMany(workspaceId, [ids[0]]));

      const result = await service.enableMany(WORKSPACE, 'alice', idsOf(keys), NOW);

      expect(result.count).toBe(1);
      expect(idsOf(result.keys)).toEqual([keys[1].id]);
    });

    it('does not enable a key that expired between the load and the write: the statement checks expiry again', async () => {
      const { service, repo } = setup();
      const expiresAt = new Date(NOW.getTime() + 1000);
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );
      await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);
      // The service believes it is before the expiry; the write happens after it
      const realSet = repo.setDisabledMany.bind(repo);
      jest.spyOn(repo, 'setDisabledMany').mockImplementationOnce((workspaceId, ids, change) =>
        realSet(workspaceId, ids, { ...change, at: new Date(expiresAt.getTime() + 1) }),
      );

      const result = await service.enableMany(WORKSPACE, 'alice', [apiKey.id], NOW);

      expect(result.count).toBe(0);
      expect(repo.keys.get(apiKey.id)?.disabledAt).toEqual(NOW);
    });

    it('goes back and forth again and again, each time recording the latest disable', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      for (let round = 1; round <= 3; round += 1) {
        const at = new Date(NOW.getTime() + round * 1000);
        expect((await service.disableMany(WORKSPACE, 'alice', [apiKey.id], at)).count).toBe(1);
        expect(repo.keys.get(apiKey.id)?.disabledAt).toEqual(at);
        expect((await service.enableMany(WORKSPACE, 'alice', [apiKey.id], at)).count).toBe(1);
        expect(repo.keys.get(apiKey.id)?.disabledAt).toBeNull();
      }
    });

    it.each([
      ['an empty list', () => []],
      ['a duplicated id', () => ['a', 'a']],
      ['101 ids', () => Array.from({ length: 101 }, (_, index) => `id-${index}`)],
    ])('refuses %s', async (_label, ids) => {
      const { service } = setup();

      await expect(service.enableMany(WORKSPACE, 'alice', ids(), NOW)).rejects.toThrow(BAD_IDS);
    });
  });

  describe('update', () => {
    it('renames and trims your own key, scopes untouched', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      const result = await service.update(
        WORKSPACE,
        'alice',
        apiKey.id,
        { name: '  deploy  ' },
        NOW,
      );

      expect(result.apiKey.name).toBe('deploy');
      expect(result).toMatchObject({ nameChanged: true, addedScopes: [], removedScopes: [] });
      expect(repo.keys.get(apiKey.id)?.name).toBe('deploy');
      expect(repo.keys.get(apiKey.id)?.scopes.toArray()).toEqual(['asset.read', 'target.read']);
      expect(repo.updateAttempts[0].patch).toEqual({ name: 'deploy' });
    });

    it('reports an unchanged name as nameChanged false', async () => {
      const { service } = setup();
      const apiKey = await issueRead(service);

      const result = await service.update(WORKSPACE, 'alice', apiKey.id, { name: ' k ' }, NOW);

      expect(result.nameChanged).toBe(false);
    });

    it('rejects an empty name', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(
        service.update(WORKSPACE, 'alice', apiKey.id, { name: '   ' }, NOW),
      ).rejects.toThrow(InvalidInputError);
      expect(repo.updateAttempts).toEqual([]);
    });

    it('requires at least one field', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(service.update(WORKSPACE, 'alice', apiKey.id, {}, NOW)).rejects.toThrow(
        new InvalidInputError('Provide a name, a preset or scopes to update'),
      );
      expect(repo.updateAttempts).toEqual([]);
    });

    it('refuses a preset together with scopes', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(
        service.update(
          WORKSPACE,
          'alice',
          apiKey.id,
          { preset: 'read', scopes: ['asset.read'] },
          NOW,
        ),
      ).rejects.toThrow(new InvalidInputError('Provide either a preset or scopes, not both'));
      expect(repo.updateAttempts).toEqual([]);
    });

    it('replaces the scopes with an explicit list and reports what changed', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      const result = await service.update(
        WORKSPACE,
        'alice',
        apiKey.id,
        { scopes: ['asset.write'] },
        NOW,
      );

      expect(result.apiKey.scopes).toEqual(['asset.write']);
      expect(result.apiKey.effectiveScopes).toEqual(['asset.write']);
      expect(result).toMatchObject({
        nameChanged: false,
        addedScopes: ['asset.write'],
        removedScopes: ['asset.read', 'target.read'],
      });
      expect(repo.keys.get(apiKey.id)?.scopes.toArray()).toEqual(['asset.write']);
      expect(repo.updateAttempts[0].patch).toEqual({ scopes: ['asset.write'] });
    });

    it('expands a preset against the owner permissions now, like issue', async () => {
      const { service } = setup();
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', scopes: ['asset.read'] },
        NOW,
      );

      const result = await service.update(WORKSPACE, 'alice', apiKey.id, { preset: 'write' }, NOW);

      expect(result.apiKey.scopes).toEqual(['asset.write', 'target.read']);
      expect(result.apiKey.permissionType).toBe('all');
    });

    it('changes the name and the scopes in one write', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await service.update(
        WORKSPACE,
        'alice',
        apiKey.id,
        { name: 'both', scopes: ['target.read'] },
        NOW,
      );

      expect(repo.updateAttempts).toHaveLength(1);
      expect(repo.updateAttempts[0].patch).toEqual({ name: 'both', scopes: ['target.read'] });
    });

    it('cannot widen beyond what the owner holds now', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(
        service.update(WORKSPACE, 'alice', apiKey.id, { scopes: ['asset.write', 'target.write'] }, NOW),
      ).rejects.toThrow(
        new InvalidInputError('API key scopes exceed your permissions. Missing: target.write'),
      );
      expect(repo.keys.get(apiKey.id)?.scopes.toArray()).toEqual(['asset.read', 'target.read']);
    });

    it('checks against the CURRENT permissions of the owner, not those at issue time', async () => {
      const { service, members } = setup();
      const apiKey = await issueRead(service);
      members.add(WORKSPACE, 'alice', ['asset.read', 'apikey.write']);

      await expect(
        service.update(WORKSPACE, 'alice', apiKey.id, { scopes: ['target.read'] }, NOW),
      ).rejects.toThrow(InvalidInputError);
      await expect(
        service.update(WORKSPACE, 'alice', apiKey.id, { preset: 'write' }, NOW),
      ).resolves.toMatchObject({ apiKey: { scopes: ['asset.read'] } });
    });

    it.each([
      ['empty', [], 'At least one scope is required'],
      ['forbidden', ['apikey.write'], 'API key scope not allowed: apikey.write'],
      ['the wildcard', ['*'], 'API key scope not allowed: *'],
      ['outside the catalog', ['ghost.read'], 'Unknown API key scope: ghost.read'],
    ])('rejects scopes that are %s with 400 and writes nothing', async (_label, scopes, message) => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(
        service.update(WORKSPACE, 'alice', apiKey.id, { name: 'renamed', scopes }, NOW),
      ).rejects.toThrow(new InvalidInputError(message));

      expect(repo.updateAttempts).toEqual([]);
      expect(repo.keys.get(apiKey.id)?.name).toBe('k');
    });

    it('edits only your own keys: another member gets 404, even with apikey.manage', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      for (const userId of ['bob', 'admin']) {
        await expect(
          service.update(WORKSPACE, userId, apiKey.id, { name: 'mine now' }, NOW),
        ).rejects.toThrow(new NotFoundError('API key not found'));
      }
      expect(repo.updateAttempts).toEqual([]);
    });

    it('answers 404 for a key that does not exist', async () => {
      const { service } = setup();

      await expect(
        service.update(WORKSPACE, 'alice', 'missing', { name: 'x' }, NOW),
      ).rejects.toThrow(new NotFoundError('API key not found'));
    });

    it.each(['disabled', 'expired'])('edits a %s key too and keeps its status', async (state) => {
      const { service } = setup();
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );
      if (state === 'disabled') await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);
      const at = state === 'expired' ? new Date(expiresAt.getTime() + 1) : NOW;

      const result = await service.update(
        WORKSPACE,
        'alice',
        apiKey.id,
        { name: 'renamed', scopes: ['asset.write'] },
        at,
      );

      expect(result.apiKey).toMatchObject({ name: 'renamed', scopes: ['asset.write'], status: state });
    });

    it('cannot undo a disable made between the load and the write (stale copy)', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);
      const disabledAt = new Date(NOW.getTime() + 500);
      raceAfterNextLoad(repo, (workspaceId, id) =>
        repo.setDisabledMany(workspaceId, [id], { disabled: true, byUserId: 'admin', at: disabledAt }),
      );

      const result = await service.update(
        WORKSPACE,
        'alice',
        apiKey.id,
        { name: 'renamed', scopes: ['asset.write'] },
        NOW,
      );

      const stored = repo.keys.get(apiKey.id)!;
      expect(stored.disabledAt).toEqual(disabledAt);
      expect(stored.disabledByUserId).toBe('admin');
      expect(stored.name).toBe('renamed');
      expect(result.apiKey.status).toBe('disabled');
    });

    it('cannot re-disable a key enabled between the load and the write', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);
      await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);
      raceAfterNextLoad(repo, (workspaceId, id) =>
        repo.setDisabledMany(workspaceId, [id], { disabled: false, at: NOW }),
      );

      const result = await service.update(WORKSPACE, 'alice', apiKey.id, { name: 'renamed' }, NOW);

      expect(repo.keys.get(apiKey.id)?.disabledAt).toBeNull();
      expect(result.apiKey.status).toBe('active');
    });

    it('does not touch lastUsedAt or the expiry', async () => {
      const { service, repo } = setup();
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );
      const used = new Date(NOW.getTime() + 100);
      repo.keys.set(
        apiKey.id,
        ApiKey.restore({ ...repo.keys.get(apiKey.id)!.snapshot(), lastUsedAt: used }),
      );

      await service.update(WORKSPACE, 'alice', apiKey.id, { name: 'renamed' }, NOW);

      expect(repo.keys.get(apiKey.id)?.lastUsedAt).toEqual(used);
      expect(repo.keys.get(apiKey.id)?.expiresAt).toEqual(expiresAt);
    });

    it('answers 404 when the key was deleted between the load and the write', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);
      raceAfterNextLoad(repo, (workspaceId, id) => repo.deleteMany(workspaceId, [id]));

      await expect(
        service.update(WORKSPACE, 'alice', apiKey.id, { name: 'again' }, NOW),
      ).rejects.toThrow(new NotFoundError('API key not found'));
    });

    it('narrows or widens the effective scopes at once, never beyond the owner', async () => {
      const { service } = setup();
      const apiKey = await issueRead(service);

      const narrowed = await service.update(WORKSPACE, 'alice', apiKey.id, { scopes: ['asset.write'] }, NOW);
      const widened = await service.update(WORKSPACE, 'alice', apiKey.id, { preset: 'write' }, NOW);

      expect(narrowed.apiKey.effectiveScopes).toEqual(['asset.write']);
      expect(widened.apiKey.effectiveScopes).toEqual(['asset.write', 'target.read']);
    });
  });

  describe('deleteMany', () => {
    it('deletes your own keys for good and reports what was deleted', async () => {
      const { service, repo } = setup();
      const [one, two] = [await issueRead(service, 'alice', 'one'), await issueRead(service, 'alice', 'two')];

      const result = await service.deleteMany(WORKSPACE, 'alice', [one.id, two.id]);

      expect(result.count).toBe(2);
      expect(result.keys).toEqual([
        { id: one.id, publicId: one.publicId, name: 'one' },
        { id: two.id, publicId: two.publicId, name: 'two' },
      ]);
      expect(repo.keys.size).toBe(0);
      await expect(service.get(WORKSPACE, 'alice', one.id, NOW)).rejects.toThrow(NOT_FOUND);
      expect(await service.listOwn(WORKSPACE, 'alice', NOW)).toEqual([]);
    });

    it('works for a list of one', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      const result = await service.deleteMany(WORKSPACE, 'alice', [apiKey.id]);

      expect(result.count).toBe(1);
      expect(repo.keys.has(apiKey.id)).toBe(false);
    });

    it("lets a holder of apikey.manage delete other members' keys, mixed with their own", async () => {
      const { service, repo } = setup();
      const theirs = await issueRead(service, 'alice', 'theirs');
      const own = await issueRead(service, 'admin', 'own');

      const result = await service.deleteMany(WORKSPACE, 'admin', [theirs.id, own.id]);

      expect(result.count).toBe(2);
      expect(repo.keys.size).toBe(0);
    });

    it('is all or nothing: one key of someone else (no apikey.manage) is 404 and your own stays', async () => {
      const { service, repo } = setup();
      const mine = await issueRead(service, 'bob', 'mine');
      const theirs = await issueRead(service, 'alice', 'theirs');

      await expect(service.deleteMany(WORKSPACE, 'bob', [mine.id, theirs.id])).rejects.toThrow(
        NOT_FOUND,
      );

      expect(repo.keys.has(mine.id)).toBe(true);
      expect(repo.keys.has(theirs.id)).toBe(true);
      expect(repo.deleteAttempts).toEqual([]);
    });

    it('is all or nothing: one unknown id is 404 and the known keys stay', async () => {
      const { service, repo } = setup();
      const apiKey = await issueRead(service);

      await expect(service.deleteMany(WORKSPACE, 'alice', [apiKey.id, 'missing'])).rejects.toThrow(
        NOT_FOUND,
      );

      expect(repo.keys.has(apiKey.id)).toBe(true);
      expect(repo.deleteAttempts).toEqual([]);
    });

    it('answers 404 for a second delete of the same key', async () => {
      const { service } = setup();
      const apiKey = await issueRead(service);
      await service.deleteMany(WORKSPACE, 'alice', [apiKey.id]);

      await expect(service.deleteMany(WORKSPACE, 'alice', [apiKey.id])).rejects.toThrow(NOT_FOUND);
    });

    it('answers 404 for a key of another workspace', async () => {
      const { service, members, repo } = setup();
      const apiKey = await issueRead(service);
      members.add('ws-2', 'admin', ['*']);

      await expect(service.deleteMany('ws-2', 'admin', [apiKey.id])).rejects.toThrow(NOT_FOUND);
      expect(repo.keys.has(apiKey.id)).toBe(true);
    });

    it('does not count a key that another request deleted after the load, and the rest still go', async () => {
      const { service, repo } = setup();
      const [one, two] = [await issueRead(service, 'alice', 'one'), await issueRead(service, 'alice', 'two')];
      raceAfterNextLoadMany(repo, (workspaceId, ids) => repo.deleteMany(workspaceId, [ids[0]]));

      const result = await service.deleteMany(WORKSPACE, 'alice', [one.id, two.id]);

      expect(result.count).toBe(1);
      expect(idsOf(result.keys)).toEqual([two.id]);
      expect(repo.keys.size).toBe(0);
    });

    it('is one repository delete for the whole list', async () => {
      const { service, repo } = setup();
      const spy = jest.spyOn(repo, 'deleteMany');
      const [one, two] = [await issueRead(service, 'alice', 'one'), await issueRead(service, 'alice', 'two')];

      await service.deleteMany(WORKSPACE, 'alice', [one.id, two.id]);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(WORKSPACE, [one.id, two.id]);
    });

    it.each(['disabled', 'expired'])('deletes a %s key too', async (state) => {
      const { service, repo } = setup();
      const expiresAt = new Date(NOW.getTime() + DAY_MS);
      const { apiKey } = await service.issue(
        WORKSPACE,
        'alice',
        { name: 'k', preset: 'read', expiresAt },
        NOW,
      );
      if (state === 'disabled') await service.disableMany(WORKSPACE, 'alice', [apiKey.id], NOW);

      await service.deleteMany(WORKSPACE, 'alice', [apiKey.id]);

      expect(repo.keys.has(apiKey.id)).toBe(false);
    });

    it.each([
      ['an empty list', () => []],
      ['a duplicated id', () => ['a', 'a']],
      ['101 ids', () => Array.from({ length: 101 }, (_, index) => `id-${index}`)],
    ])('refuses %s', async (_label, ids) => {
      const { service, repo } = setup();

      await expect(service.deleteMany(WORKSPACE, 'alice', ids())).rejects.toThrow(BAD_IDS);
      expect(repo.deleteAttempts).toEqual([]);
    });
  });

  describe('grantableScopes', () => {
    it('lists what the caller holds minus forbidden keys, with the preset expansions', async () => {
      const { service } = setup();

      const result = await service.grantableScopes(WORKSPACE, 'alice', 'en');

      expect(result.scopes).toEqual(['asset.read', 'asset.write', 'target.read']);
      expect(result.presets).toEqual({
        read: ['asset.read', 'target.read'],
        write: ['asset.write', 'target.read'],
      });
    });

    it('offers the whole catalog but the forbidden keys to a wildcard owner, workspace.write only by hand', async () => {
      const { service } = setup();

      const result = await service.grantableScopes(WORKSPACE, 'admin', 'en');

      expect(result.scopes).toEqual([
        'asset.read',
        'asset.write',
        'target.read',
        'target.write',
        'workspace.read',
        'workspace.write',
      ]);
      expect(result.presets.write).not.toContain('workspace.write');
      expect(result.presets.write).toContain('workspace.read');
      expect(result.scopes).not.toContain('apikey.manage');
      expect(result.scopes).not.toContain('member.write');
    });

    it('has empty presets when the caller holds nothing grantable', async () => {
      const { service, members } = setup();
      members.add(WORKSPACE, 'alice', ['apikey.write']);

      await expect(
        service.grantableScopes(WORKSPACE, 'alice', 'en'),
      ).resolves.toEqual({
        scopes: [],
        descriptions: {},
        presets: { read: [], write: [] },
      });
    });

    it('describes every returned scope in the request language', async () => {
      const { service, describer } = setup();

      const result = await service.grantableScopes(WORKSPACE, 'alice', 'vi');

      expect(result.descriptions).toEqual({
        'asset.read': 'vi:asset.read',
        'asset.write': 'vi:asset.write',
        'target.read': 'vi:target.read',
      });
      expect(describer.calls).toEqual([
        { keys: ['asset.read', 'asset.write', 'target.read'], lang: 'vi' },
      ]);
    });

    it('passes English through for an English request', async () => {
      const { service } = setup();

      const result = await service.grantableScopes(WORKSPACE, 'alice', 'en');

      expect(result.descriptions['asset.read']).toBe('en:asset.read');
    });

    it('has a description for exactly the scopes, none for the forbidden or unheld keys', async () => {
      const { service } = setup();

      const result = await service.grantableScopes(WORKSPACE, 'admin', 'en');

      expect(Object.keys(result.descriptions).sort()).toEqual(
        [...result.scopes].sort(),
      );
      expect(result.descriptions).not.toHaveProperty(['apikey.manage']);
      expect(result.descriptions).not.toHaveProperty(['member.write']);
    });

    it('does not ask the describer for a caller who is not a member', async () => {
      const { service, describer } = setup();

      await expect(
        service.grantableScopes(WORKSPACE, 'stranger', 'vi'),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(describer.calls).toEqual([]);
    });
  });
});

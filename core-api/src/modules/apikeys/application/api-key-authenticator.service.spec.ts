import { API_KEY_LAST_USED_THROTTLE_MS } from '../../../common/constants/app.constants';
import { AuditActorType, AuditOutcome } from '../../../common/enums/enum';
import { UnauthenticatedError } from '../../../common/errors/domain.errors';
import { ApiKey } from '../domain/api-key.aggregate';
import { disableForTest } from '../domain/api-key.testing';
import { ApiKeyToken } from '../domain/api-key-token';
import { ApiKeyAuthenticatorService } from './api-key-authenticator.service';
import {
  FakeMemberPermissions,
  FakeOwners,
  InMemoryApiKeyRepository,
  touchThreshold,
} from './api-key.testing';

const WORKSPACE = 'ws-1';
const NOW = new Date('2026-06-01T12:00:00Z');
const CATALOG = ['asset.read', 'asset.write', 'target.read'];
const INVALID = new UnauthenticatedError('Invalid API key');

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup() {
  const repo = new InMemoryApiKeyRepository();
  const members = new FakeMemberPermissions();
  const owners = new FakeOwners();
  const audit = { auditSafely: jest.fn().mockResolvedValue(undefined) };
  const redis = { client: { set: jest.fn().mockResolvedValue('OK') } };
  const authenticator = new ApiKeyAuthenticatorService(
    repo,
    members,
    owners,
    audit as never,
    redis as never,
  );
  const member = members.add(WORKSPACE, 'alice', ['asset.write', 'target.read']);
  owners.add('alice');

  const issue = (overrides: { expiresAt?: Date | null } = {}) => {
    const { apiKey, token } = ApiKey.issue(
      {
        workspaceId: WORKSPACE,
        ownerMemberId: member.memberId,
        ownerUserId: 'alice',
        name: 'CI',
        scopes: ['asset.write', 'target.read'],
        ...overrides,
      },
      ['*'],
      CATALOG,
      NOW,
    );
    repo.keys.set(apiKey.id, apiKey);
    return { apiKey, token };
  };

  return { repo, members, owners, audit, redis, authenticator, member, issue };
}

/** The same token with its last character changed: same public id, wrong secret. */
function withWrongSecret(token: string): string {
  const last = token.endsWith('a') ? 'b' : 'a';
  return token.slice(0, -1) + last;
}

describe('ApiKeyAuthenticatorService', () => {
  describe('authenticate', () => {
    it('returns the principal and the owner for a valid token', async () => {
      const { authenticator, issue, member } = setup();
      const { apiKey, token } = issue();

      const result = await authenticator.authenticate(token, NOW);

      expect(result.principal).toEqual({
        apiKeyId: apiKey.id,
        publicId: apiKey.publicId,
        name: 'CI',
        workspaceId: WORKSPACE,
        memberId: member.memberId,
        userId: 'alice',
        scopes: ['asset.write', 'target.read'],
      });
      expect(result.owner).toMatchObject({
        id: 'alice',
        email: 'alice@example.com',
        name: 'User alice',
      });
      expect(result.owner).not.toHaveProperty('banned');
    });

    it('rejects a disabled key and accepts it again once it is enabled', async () => {
      const { authenticator, issue, repo } = setup();
      const { apiKey, token } = issue();

      await repo.setDisabledMany(WORKSPACE, [apiKey.id], { disabled: true, byUserId: 'alice', at: NOW });
      await expect(authenticator.authenticate(token, NOW)).rejects.toThrow(INVALID);

      await repo.setDisabledMany(WORKSPACE, [apiKey.id], { disabled: false, at: NOW });
      await expect(authenticator.authenticate(token, NOW)).resolves.toBeDefined();
    });

    it('never expires a key without expiry', async () => {
      const { authenticator, issue } = setup();
      const { token } = issue({ expiresAt: null });

      await expect(
        authenticator.authenticate(token, new Date('2031-01-01T00:00:00Z')),
      ).resolves.toBeDefined();
    });

    describe('every failure answers the same Invalid API key', () => {
      const cases: [string, (ctx: ReturnType<typeof setup>) => string][] = [
        ['a malformed token', () => 'not-a-token'],
        ['an empty token', () => ''],
        [
          'an unknown public id',
          () => ApiKeyToken.generate().value,
        ],
        [
          'a wrong secret',
          (ctx) => withWrongSecret(ctx.issue().token),
        ],
        [
          'a disabled key',
          (ctx) => {
            const { apiKey, token } = ctx.issue();
            disableForTest(apiKey, 'alice', NOW);
            return token;
          },
        ],
        [
          'a disabled key that also expired',
          (ctx) => {
            const { apiKey, token } = ctx.issue({
              expiresAt: new Date(NOW.getTime() + 1000),
            });
            disableForTest(apiKey, 'alice', NOW);
            return token;
          },
        ],
        [
          'an expired key',
          (ctx) =>
            ctx.issue({ expiresAt: new Date(NOW.getTime() + 1000) }).token,
        ],
        [
          'a banned owner',
          (ctx) => {
            ctx.owners.add('alice', { banned: true, banExpires: null });
            return ctx.issue().token;
          },
        ],
        [
          'an owner that no longer exists',
          (ctx) => {
            ctx.owners.accounts.delete('alice');
            return ctx.issue().token;
          },
        ],
      ];

      it.each(cases)('%s', async (name, arrange) => {
        const ctx = setup();
        const token = arrange(ctx);
        // The expiry cases are checked one hour later
        const at = name.includes('expired') ? new Date(NOW.getTime() + 3_600_000) : NOW;

        const error: unknown = await ctx.authenticator
          .authenticate(token, at)
          .then(
            () => null,
            (caught: unknown) => caught,
          );

        expect(error).toBeInstanceOf(UnauthenticatedError);
        expect((error as UnauthenticatedError).message).toBe(INVALID.message);
      });
    });

    it('does not even look the key up for a malformed token', async () => {
      const { authenticator, repo } = setup();
      const spy = jest.spyOn(repo, 'findByPublicId');

      await expect(authenticator.authenticate('oasm_short', NOW)).rejects.toThrow(INVALID);

      expect(spy).not.toHaveBeenCalled();
    });

    it('still compares against a dummy hash when the public id is unknown', async () => {
      const { authenticator } = setup();
      const matches = jest.spyOn(ApiKeyToken.prototype, 'matches');

      await expect(
        authenticator.authenticate(ApiKeyToken.generate().value, NOW),
      ).rejects.toThrow(INVALID);

      expect(matches).toHaveBeenCalledTimes(1);
      expect(matches).toHaveBeenCalledWith('0'.repeat(64));
      matches.mockRestore();
    });

    describe('banned owners', () => {
      it('lets an owner whose ban has expired through', async () => {
        const { authenticator, owners, issue } = setup();
        owners.add('alice', {
          banned: true,
          banExpires: new Date('2026-05-01T00:00:00Z'),
        });
        const { token } = issue();

        await expect(authenticator.authenticate(token, NOW)).resolves.toBeDefined();
      });

      it('rejects an owner whose ban has not expired yet', async () => {
        const { authenticator, owners, issue } = setup();
        owners.add('alice', {
          banned: true,
          banExpires: new Date('2026-07-01T00:00:00Z'),
        });
        const { token } = issue();

        await expect(authenticator.authenticate(token, NOW)).rejects.toThrow(INVALID);
      });

      it('lets an owner through when banned is false', async () => {
        const { authenticator, owners, issue } = setup();
        owners.add('alice', { banned: false, banExpires: new Date('2027-01-01') });
        const { token } = issue();

        await expect(authenticator.authenticate(token, NOW)).resolves.toBeDefined();
      });
    });

    describe('audit of failures', () => {
      it('records api_key.auth_failed once for a known key with a wrong secret', async () => {
        const { authenticator, issue, audit, redis } = setup();
        const { apiKey, token } = issue();
        const wrong = withWrongSecret(token);

        await expect(authenticator.authenticate(wrong, NOW)).rejects.toThrow(INVALID);
        await flush();

        expect(redis.client.set).toHaveBeenCalledWith(
          `api-key-auth-failed:${apiKey.id}`,
          '1',
          'EX',
          300,
          'NX',
        );
        expect(audit.auditSafely).toHaveBeenCalledTimes(1);
        expect(audit.auditSafely).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'api_key.auth_failed',
            outcome: AuditOutcome.Denied,
            actorType: AuditActorType.ApiKey,
            actorId: 'alice',
            workspaceId: WORKSPACE,
            resourceType: 'api_key',
            resourceId: apiKey.id,
            metadata: expect.objectContaining({
              keyId: apiKey.id,
              keyPublicId: apiKey.publicId,
            }),
          }),
        );
      });

      it('never puts a token or secret into the audit input', async () => {
        const { authenticator, issue, audit } = setup();
        const { apiKey, token } = issue();
        const wrong = withWrongSecret(token);

        await authenticator.authenticate(wrong, NOW).catch(() => undefined);
        await flush();

        const serialised = JSON.stringify(audit.auditSafely.mock.calls);
        expect(serialised).not.toContain(token);
        expect(serialised).not.toContain(wrong);
        expect(serialised).not.toContain(apiKey.secretHash);
        expect(serialised).not.toMatch(/oasm_/);
        expect(serialised).not.toMatch(/apiKey/i);
      });

      it.each([
        ['disabled', (key: ApiKey) => disableForTest(key, 'alice', NOW)],
      ])('records a failure for a %s key too', async (_name, mutate) => {
        const { authenticator, issue, audit } = setup();
        const { apiKey, token } = issue();
        mutate(apiKey);

        await authenticator.authenticate(token, NOW).catch(() => undefined);
        await flush();

        expect(audit.auditSafely).toHaveBeenCalledTimes(1);
      });

      it('audits a disabled key like any known key: same throttle, reason disabled', async () => {
        const { authenticator, issue, audit, redis } = setup();
        const { apiKey, token } = issue();
        disableForTest(apiKey, 'alice', NOW);

        await authenticator.authenticate(token, NOW).catch(() => undefined);
        await flush();

        expect(redis.client.set).toHaveBeenCalledWith(
          `api-key-auth-failed:${apiKey.id}`,
          '1',
          'EX',
          300,
          'NX',
        );
        expect(audit.auditSafely).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'api_key.auth_failed',
            outcome: AuditOutcome.Denied,
            metadata: expect.objectContaining({ keyId: apiKey.id, reason: 'disabled' }),
          }),
        );
      });

      it('records a banned owner as a failure of the known key', async () => {
        const { authenticator, issue, audit, owners } = setup();
        owners.add('alice', { banned: true, banExpires: null });
        const { token } = issue();

        await authenticator.authenticate(token, NOW).catch(() => undefined);
        await flush();

        expect(audit.auditSafely).toHaveBeenCalledTimes(1);
      });

      it('writes at most one audit row per key per window', async () => {
        const { authenticator, issue, audit, redis } = setup();
        const { token } = issue();
        const wrong = withWrongSecret(token);
        redis.client.set.mockResolvedValueOnce('OK').mockResolvedValue(null);

        for (let i = 0; i < 3; i += 1) {
          await authenticator.authenticate(wrong, NOW).catch(() => undefined);
        }
        await flush();

        expect(redis.client.set).toHaveBeenCalledTimes(3);
        expect(audit.auditSafely).toHaveBeenCalledTimes(1);
      });

      it('does not audit a malformed token or an unknown public id', async () => {
        const { authenticator, audit, redis } = setup();

        await authenticator.authenticate('garbage', NOW).catch(() => undefined);
        await authenticator
          .authenticate(ApiKeyToken.generate().value, NOW)
          .catch(() => undefined);
        await flush();

        expect(redis.client.set).not.toHaveBeenCalled();
        expect(audit.auditSafely).not.toHaveBeenCalled();
      });

      it('does not audit a success', async () => {
        const { authenticator, issue, audit } = setup();
        const { token } = issue();

        await authenticator.authenticate(token, NOW);
        await flush();

        expect(audit.auditSafely).not.toHaveBeenCalled();
      });

      it('still answers Invalid API key, without auditing, when Redis is down', async () => {
        const { authenticator, issue, audit, redis } = setup();
        const { token } = issue();
        redis.client.set.mockRejectedValue(new Error('redis down'));

        await expect(
          authenticator.authenticate(withWrongSecret(token), NOW),
        ).rejects.toThrow(INVALID);
        await flush();

        expect(audit.auditSafely).not.toHaveBeenCalled();
      });

      it('does not wait for the audit write before it answers', async () => {
        const { authenticator, issue, audit } = setup();
        const { token } = issue();
        audit.auditSafely.mockReturnValue(new Promise(() => undefined));

        await expect(
          authenticator.authenticate(withWrongSecret(token), NOW),
        ).rejects.toThrow(INVALID);
      });
    });
  });

  describe('isActive', () => {
    it('is true for a live key whose owner is still a member and not banned', async () => {
      const { authenticator, issue } = setup();
      const { apiKey } = issue();

      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(true);
    });

    it('is false for an unknown key', async () => {
      const { authenticator } = setup();

      await expect(authenticator.isActive('missing', NOW)).resolves.toBe(false);
    });

    it('is false once the key is disabled and true again once it is enabled', async () => {
      const { authenticator, issue } = setup();
      const { apiKey } = issue();
      disableForTest(apiKey, 'alice', NOW);

      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(false);

      apiKey.enable(NOW);
      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(true);
    });

    it('is false once the key expired', async () => {
      const { authenticator, issue } = setup();
      const { apiKey } = issue({ expiresAt: new Date(NOW.getTime() + 1000) });

      await expect(
        authenticator.isActive(apiKey.id, new Date(NOW.getTime() + 2000)),
      ).resolves.toBe(false);
    });

    it('is false when the owner left the workspace', async () => {
      const { authenticator, issue, members } = setup();
      const { apiKey } = issue();
      members.remove(WORKSPACE, 'alice');

      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(false);
    });

    it('is false when the owner rejoined under a new membership', async () => {
      const { authenticator, issue, members } = setup();
      const { apiKey } = issue();
      members.add(WORKSPACE, 'alice', ['*'], 'another-member-row');

      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(false);
    });

    it('is false when the owner is banned and true when the ban expired', async () => {
      const { authenticator, issue, owners } = setup();
      const { apiKey } = issue();

      owners.add('alice', { banned: true, banExpires: null });
      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(false);

      owners.add('alice', { banned: true, banExpires: new Date('2026-01-01') });
      await expect(authenticator.isActive(apiKey.id, NOW)).resolves.toBe(true);
    });
  });

  describe('touchLastUsed', () => {
    it('updates lastUsedAt for a key never used', async () => {
      const { authenticator, issue, repo } = setup();
      const { apiKey } = issue();

      await authenticator.touchLastUsed(apiKey.id, NOW);

      expect(repo.touches).toEqual([
        {
          workspaceId: apiKey.workspaceId,
          id: apiKey.id,
          at: NOW,
          notBefore: touchThreshold(NOW),
        },
      ]);
    });

    it('skips the write when the key was used within the throttle window', async () => {
      const { authenticator, issue, repo } = setup();
      const { apiKey } = issue();
      const props = apiKey.snapshot();
      repo.keys.set(
        apiKey.id,
        ApiKey.restore({
          ...props,
          lastUsedAt: new Date(NOW.getTime() - API_KEY_LAST_USED_THROTTLE_MS + 1),
        }),
      );

      await authenticator.touchLastUsed(apiKey.id, NOW);

      expect(repo.touches).toEqual([]);
    });

    it('writes again once the window passed', async () => {
      const { authenticator, issue, repo } = setup();
      const { apiKey } = issue();
      repo.keys.set(
        apiKey.id,
        ApiKey.restore({
          ...apiKey.snapshot(),
          lastUsedAt: new Date(NOW.getTime() - API_KEY_LAST_USED_THROTTLE_MS),
        }),
      );

      await authenticator.touchLastUsed(apiKey.id, NOW);

      expect(repo.touches).toHaveLength(1);
    });

    it('does nothing for an unknown key', async () => {
      const { authenticator, repo } = setup();

      await expect(authenticator.touchLastUsed('missing', NOW)).resolves.toBeUndefined();

      expect(repo.touches).toEqual([]);
    });
  });
});

// better-auth ships ESM that the SWC jest transform does not process; the
// hooks only need APIError, so stub it with a class that keeps the body.
jest.mock('better-auth/api', () => ({
  APIError: class APIError extends Error {
    constructor(
      readonly status: string,
      readonly body?: { message?: string; code?: string },
    ) {
      super(body?.message);
    }
  },
}));

import { Role } from '@/common/enums/enum';
import { APIError } from 'better-auth/api';
import { guardSsoAccount, markNewSsoUser, syncSsoRole, type SsoHookContext } from './sso-hooks';
import {
  applySsoProviders,
  ssoOAuthConfigs,
  SsoProviderType,
  type SsoRuntimeProvider,
} from './sso-registry';

const jwt = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

const provider = (overrides: Partial<SsoRuntimeProvider> = {}): SsoRuntimeProvider => ({
  providerId: 'entra',
  type: SsoProviderType.ENTRA,
  tenantId: 'contoso.onmicrosoft.com',
  issuerUrl: null,
  clientId: 'client-1',
  clientSecret: 'secret',
  scopes: ['openid'],
  pkce: true,
  allowSignUp: true,
  allowAccountLinking: false,
  roleSync: true,
  roleClaim: 'roles',
  adminRoleValues: ['OASM.Admin'],
  allowedRoleValues: [],
  ...overrides,
});

type User = { id: string; role?: string; banned?: boolean | null };

const context = (
  users: User[],
  accounts: { providerId: string; accountId: string; userId: string }[] = [],
  path = '/oauth2/callback/:providerId',
) => {
  const internalAdapter = {
    findUserById: jest.fn((id: string) =>
      Promise.resolve(users.find((u) => u.id === id) ?? null),
    ),
    findAccounts: jest.fn((userId: string) =>
      Promise.resolve(accounts.filter((a) => a.userId === userId)),
    ),
    updateUser: jest.fn((id: string, data: Partial<User>) => {
      Object.assign(users.find((u) => u.id === id) ?? {}, data);
      return Promise.resolve(null);
    }),
  };
  return {
    path,
    params: { providerId: 'entra' },
    context: { internalAdapter, logger: { error: jest.fn() } },
  } as unknown as NonNullable<SsoHookContext> & {
    context: { internalAdapter: typeof internalAdapter };
  };
};

const refusedLink = async (promise: Promise<void>) => {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(APIError);
  expect((error as Error).message).toBe('account not linked');
};

/** Reads an ID token as the callback would, which stores the pending role */
const signIn = (p: SsoRuntimeProvider, roles: string[], oid = 'oid-1') =>
  ssoOAuthConfigs[0].getUserInfo!({
    idToken: jwt({ aud: p.clientId, oid, email: 'a@b.c', roles }),
  });

describe('sso-hooks', () => {
  afterEach(() => applySsoProviders([]));

  describe('guardSsoAccount', () => {
    it('lets a password account through untouched', async () => {
      await expect(
        guardSsoAccount({ providerId: 'credential', userId: 'u' }, null),
      ).resolves.toBeUndefined();
    });

    it('refuses a provider that is not loaded', async () => {
      await refusedLink(
        guardSsoAccount({ providerId: 'gone', userId: 'u' }, context([])),
      );
    });

    it('lets the first account of a user made by the same callback through', async () => {
      applySsoProviders([provider()]);
      const ctx = context([]);
      const id = markNewSsoUser(ctx)!;
      await expect(
        guardSsoAccount({ providerId: 'entra', userId: id }, ctx),
      ).resolves.toBeUndefined();
      // Another request does not share the mark
      await refusedLink(
        guardSsoAccount({ providerId: 'entra', userId: id }, context([])),
      );
    });

    it('refuses an existing user, even one without accounts, unless linking is on', async () => {
      applySsoProviders([provider()]);
      const users = [{ id: 'no-accounts', role: Role.USER }];
      await refusedLink(
        guardSsoAccount({ providerId: 'entra', userId: 'no-accounts' }, context(users)),
      );

      applySsoProviders([provider({ allowAccountLinking: true })]);
      await expect(
        guardSsoAccount({ providerId: 'entra', userId: 'no-accounts' }, context(users)),
      ).resolves.toBeUndefined();
    });

    it('never gives the bot user an SSO account', async () => {
      applySsoProviders([provider({ allowAccountLinking: true })]);
      await refusedLink(
        guardSsoAccount(
          { providerId: 'entra', userId: 'bot' },
          context([{ id: 'bot', role: Role.BOT }]),
        ),
      );
    });

    it('refuses a new user before it is created when the provider is not loaded', () => {
      expect(() => markNewSsoUser(context([]))).toThrow('account not linked');
    });

    it('marks new users only on the SSO callback', () => {
      expect(markNewSsoUser(context([], [], '/sign-up/email'))).toBeUndefined();
      expect(markNewSsoUser(null)).toBeUndefined();
    });
  });

  describe('syncSsoRole', () => {
    const account = { providerId: 'entra', accountId: 'oid-1', userId: 'u1' };

    it('sets the role read at this sign-in', async () => {
      const p = provider();
      applySsoProviders([p]);
      const users = [{ id: 'u1', role: Role.USER }];
      await signIn(p, ['OASM.Admin']);
      await syncSsoRole('u1', context(users, [account]));
      expect(users[0].role).toBe(Role.ADMIN);
    });

    it('finds the identity that signed in among several at the provider', async () => {
      const p = provider();
      applySsoProviders([p]);
      const users = [{ id: 'u1', role: Role.USER }];
      await signIn(p, ['OASM.Admin'], 'oid-2');
      const accounts = [account, { ...account, accountId: 'oid-2' }];
      await syncSsoRole('u1', context(users, accounts));
      expect(users[0].role).toBe(Role.ADMIN);
    });

    it('leaves banned users and the bot user alone', async () => {
      const p = provider();
      applySsoProviders([p]);
      const users = [{ id: 'u1', role: Role.USER, banned: true }];
      await signIn(p, ['OASM.Admin']);
      const ctx = context(users, [account]);
      await syncSsoRole('u1', ctx);
      expect(ctx.context.internalAdapter.updateUser).not.toHaveBeenCalled();
      expect(users[0].role).toBe(Role.USER);
    });

    it('does nothing outside the SSO callback', async () => {
      const p = provider();
      applySsoProviders([p]);
      await signIn(p, ['OASM.Admin']);
      const ctx = context([{ id: 'u1', role: Role.USER }], [account], '/sign-in/email');
      await syncSsoRole('u1', ctx);
      expect(ctx.context.internalAdapter.findAccounts).not.toHaveBeenCalled();
    });

    it('refuses the sign-in when the role cannot be written', async () => {
      const p = provider();
      applySsoProviders([p]);
      await signIn(p, ['OASM.Admin']);
      const ctx = context([{ id: 'u1', role: Role.USER }], [account]);
      ctx.context.internalAdapter.updateUser.mockRejectedValueOnce(new Error('db down'));
      const error: unknown = await syncSsoRole('u1', ctx).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(APIError);
      expect((error as { body?: { code?: string } }).body?.code).toBe('ROLE_SYNC_FAILED');
    });
  });
});

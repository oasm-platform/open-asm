import {
  resolveTrustedOrigins,
  trustedRequestOrigins,
} from '@/common/config/allowed-origins';
import { isLocalEnv } from '@/common/config/runtime-env';
import { parseTrustedProxies } from '@/common/config/trusted-proxies';
import { PENDING_APPROVAL_REASON } from '@/common/constants/app.constants';
import { Role } from '@/common/enums/enum';
import { databaseConnectionConfig } from '@/database/database-config';
import { betterAuth, type Auth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { admin, genericOAuth, openAPI } from 'better-auth/plugins';
import { randomUUID } from 'crypto';
import 'dotenv/config';
import { readdirSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { z } from 'zod';
import { resolveAuthSecret } from './auth-env';
import { logBetterAuth } from './auth-logger';
import { createRateLimitStorage } from './rate-limit-storage';
import { createSessionRedis, createSessionStorage } from './session-storage';
import {
  getSsoProvider,
  ssoOAuthConfigs,
  takePendingRole,
} from './sso/sso-registry';

// Redis for the session cache and the rate limiter. The connection is its
// own: this instance is built at import time, outside Nest DI, before
// RedisService.
const authRedis = createSessionRedis(process.env.REDIS_URL);
const trustedOrigins = resolveTrustedOrigins();
const RATE_LIMIT_WINDOW_SECONDS = 60;

// Same folders nestjs-i18n loads (app.module.ts), read here because this
// instance is built before Nest boots.
const SUPPORTED_LANGUAGES = readdirSync(join(__dirname, '../../i18n'), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

type HookContext = {
  path?: string;
  params?: Record<string, unknown>;
  context: Pick<Awaited<Auth['$context']>, 'internalAdapter' | 'logger'>;
} | null;

const isSsoCallback = (ctx: HookContext): ctx is NonNullable<HookContext> =>
  !!ctx?.path?.startsWith('/oauth2/callback/');

/**
 * Users created by the SSO callback that is running, per request: their own
 * first account is not a link. The id is set in user.create.before (better-
 * auth keeps a given id) because the account hook runs before the user's
 * create.after.
 */
const newSsoUsers = new WeakMap<object, Set<string>>();

const refuseLink = (): never => {
  // APIError is an Error at runtime; its better-call typing hides that
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  throw new APIError('FORBIDDEN', { message: 'account not linked' });
};

/**
 * An SSO account may only be added to an existing user when the admin turned
 * on linking for its provider: better-auth links by email, which hands the
 * local account, possibly an admin, to whoever controls that address at the
 * provider. A provider that is not loaded refuses, and the bot user never
 * gets an SSO account.
 */
async function guardSsoAccount(
  account: { providerId: string; userId: string },
  ctx: HookContext,
): Promise<void> {
  if (account.providerId === 'credential') return;
  const provider = getSsoProvider(account.providerId);
  if (!provider) return refuseLink();
  if (ctx && newSsoUsers.get(ctx)?.has(account.userId)) return;
  if (!provider.allowAccountLinking || !ctx) return refuseLink();
  const user = (await ctx.context.internalAdapter.findUserById(
    account.userId,
  )) as { role?: string } | null;
  if (!user || user.role === Role.BOT) return refuseLink();
}

/**
 * Sets the user's platform role from the role claim read at this SSO sign-in
 * (sso-registry.ts), when the provider has role sync on. Runs in
 * session.create.before: after the admin plugin's own hook refused banned and
 * pending users, and before the session is written, so the session carries
 * the new role. A failure refuses the sign-in (redirect to the error URL)
 * instead of keeping a role the provider no longer grants.
 */
async function syncSsoRole(userId: string, ctx: HookContext): Promise<void> {
  if (!isSsoCallback(ctx)) return;
  const providerId = ctx.params?.providerId;
  if (typeof providerId !== 'string' || !getSsoProvider(providerId)?.roleSync) {
    return;
  }
  try {
    const { internalAdapter } = ctx.context;
    const accounts = await internalAdapter.findAccounts(userId);
    const account = accounts.find((a) => a.providerId === providerId);
    if (!account) return;
    const role = takePendingRole(providerId, account.accountId);
    if (!role) return;
    const user = (await internalAdapter.findUserById(userId)) as {
      role?: string;
      banned?: boolean | null;
    } | null;
    if (!user || user.banned || user.role === role || user.role === Role.BOT) {
      return;
    }
    await internalAdapter.updateUser(userId, { role });
  } catch (error) {
    ctx.context.logger.error('SSO role sync failed', error);
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw new APIError('FORBIDDEN', {
      message: 'Could not set the role from the provider',
      code: 'ROLE_SYNC_FAILED',
    });
  }
}

export const auth: unknown = betterAuth({
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
  database: new Pool(databaseConnectionConfig),
  // Public URL of the console, shared with the Telegram webhook. Unset (local
  // development), links such as email verification use the request's host.
  baseURL: process.env.BASE_URL || undefined,
  // Signs session cookies and email verification links; required when deployed
  secret: resolveAuthSecret(),
  logger: { log: logBetterAuth },
  // Sessions are resolved from Redis first; the database is only queried on a
  // cache miss. See session-storage.ts.
  secondaryStorage: createSessionStorage(
    authRedis,
    () => (auth as Auth).$context,
  ),
  // Errors before the OAuth state is read (the provider's own `error`, a
  // missing or mismatched state) go here instead of better-auth's bare error
  // page. Only the OAuth flows use it. BASE_URL is the console's public URL;
  // without it the console and /api share the request's origin.
  onAPIError: {
    errorURL: `${(process.env.BASE_URL ?? '').trim().replace(/\/+$/, '')}/login?sso=failed`,
  },
  plugins: [
    admin({
      defaultRole: Role.USER,
      adminRoles: [Role.ADMIN],
      // Shown to banned accounts and to sign-ups still pending approval alike
      bannedUserMessage:
        'Your account is not active. Contact your administrator.',
    }),
    openAPI({
      path: '/docs',
      // The plugin's own Scalar page (/api/auth/docs) is a second API
      // reference of the auth endpoints; deployed, only /api/platform/docs is
      // served. /open-api/generate-schema is a separate endpoint and stays.
      disableDefaultReference: !isLocalEnv(),
    }),
    // Single sign-on (OpenID Connect). The providers are edited in the admin
    // console and loaded into this array by SsoProvidersService; it starts
    // empty, so a deployment without providers serves no SSO.
    genericOAuth({ config: ssoOAuthConfigs }),
  ],
  // A cookie-carrying POST is refused unless its Origin is trusted: BASE_URL,
  // TRUSTED_ORIGINS, or the request's own origin (see trustedRequestOrigins).
  trustedOrigins: (request) => trustedRequestOrigins(trustedOrigins, request),
  advanced: {
    // better-auth skips its origin and CSRF checks under NODE_ENV=test unless
    // told otherwise; keeping them on lets the e2e suite exercise them.
    disableOriginCheck: false,
    database: {
      generateId: () => randomUUID(),
    },
    // Behind several proxies X-Forwarded-For has more than one hop; without
    // trusted proxies Better Auth cannot resolve the client and rate-limits
    // every user in one shared bucket.
    ipAddress: {
      trustedProxies: parseTrustedProxies(process.env.TRUSTED_PROXIES),
    },
    cookies: {
      session_token: {
        name: 'session',
        // better-auth adds SameSite=Lax, and Secure with the `__Secure-` name
        // prefix when BASE_URL is https (or unset under NODE_ENV=production).
        attributes: {
          httpOnly: true,
        },
      },
    },
  },
  rateLimit: {
    // The limiter is 100 req / 60s. An e2e suite that signs up users and
    // fires auth guard matrices trips it and then fails on rate limit
    // instead of on the behaviour under test. Only the e2e harness sets this
    // flag (core-api/test/pin-test-env.ts); no deployed environment does.
    enabled: process.env.AUTH_RATE_LIMIT_DISABLED !== 'true',
    window: RATE_LIMIT_WINDOW_SECONDS,
    max: 100,
    // Counted in Redis, so every API replica shares one budget per client
    customStorage: createRateLimitStorage(authRedis, RATE_LIMIT_WINDOW_SECONDS),
    modelName: 'auth-rate-limit',
  },
  emailAndPassword: {
    enabled: true,
    // A public sign-up starts pending approval, so it gets no session. With
    // this off better-auth also answers a taken email like a new one.
    autoSignIn: false,
  },
  // A public sign-up gets a link to confirm its email; an admin can approve
  // the account once it is confirmed (PendingApprovalHook). The sender is set
  // at boot by MailService, which uses the mail server from system settings.
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: false,
    expiresIn: 24 * 60 * 60,
  },
  databaseHooks: {
    account: {
      create: {
        // An SSO sign-in whose email matches an existing account would link
        // to it; see guardSsoAccount
        before: async (account, ctx) => {
          await guardSsoAccount(account, ctx as HookContext);
        },
      },
    },
    session: {
      create: {
        before: async (session, ctx) => {
          await syncSsoRole(session.userId, ctx as HookContext);
        },
      },
    },
    user: {
      create: {
        // Accounts made through public sign-up wait for an admin: they start
        // banned with PENDING_APPROVAL_REASON, and approving is unbanning.
        // Only HTTP calls carry a request, so the first-admin bootstrap
        // (`auth.api.signUpEmail`) and `/admin/create-user` are not affected.
        // A user made by an SSO callback gets its id here, so the account
        // hook can tell it apart from an existing user (guardSsoAccount).
        before: (user, ctx) => {
          if (isSsoCallback(ctx as HookContext) && ctx) {
            const id = randomUUID();
            const ids = newSsoUsers.get(ctx) ?? new Set<string>();
            ids.add(id);
            newSsoUsers.set(ctx, ids);
            return Promise.resolve({ data: { ...user, id } });
          }
          return Promise.resolve(
            ctx?.path === '/sign-up/email' && ctx.request
              ? {
                  data: {
                    ...user,
                    banned: true,
                    banReason: PENDING_APPROVAL_REASON,
                  },
                }
              : undefined,
          );
        },
      },
    },
  },
  // Filled at boot by AuthModule from @Hook() providers (e.g. SignUpHook);
  // without this object AuthModule skips hook setup.
  hooks: {},
  session: {
    freshAge: 10,
    modelName: 'sessions',
    // Keep writing sessions to the database alongside Redis, so the database
    // stays the source of truth and a cache miss can fall back to it.
    storeSessionInDatabase: true,
  },
  // Deleting users is intentionally disabled: a user row deletion cascades
  // through `workspaces.ownerId` (ON DELETE CASCADE) and would wipe every
  // workspace they own along with all scan data. Admins ban instead.
  // `/delete-user*` (self-service) is blocked too, for the same reason.
  // `/admin/list-users` and `/admin/get-user` are replaced by GET /api/admin/users
  // and GET /api/admin/users/:id.
  // Public sign-up (`/sign-up/email`) is not listed: SignUpHook opens or closes
  // it from the `auth.allowSignUp` system setting (closed by default), and the
  // accounts it makes wait for approval (`databaseHooks` below). Admins create
  // accounts with `/admin/create-user`.
  disabledPaths: [
    '/admin/remove-user',
    '/admin/list-users',
    '/admin/get-user',
    '/delete-user',
    '/delete-user/callback',
  ],
  user: {
    modelName: 'users',
    additionalFields: {
      role: {
        type: 'string',
        enum: Role,
        default: Role.USER,
      },
      // The console language, kept on the account so it follows the user
      // across browsers. Set through better-auth `update-user`.
      language: {
        type: 'string',
        defaultValue: 'en',
        validator: {
          input: z.enum(SUPPORTED_LANGUAGES as [string, ...string[]]),
        },
      },
    },
  },
  account: {
    modelName: 'accounts',
  },
  verification: {
    modelName: 'verifications',
    // With secondaryStorage set, Better Auth would move verifications to Redis
    // too. The session storage ignores them, so they stay database-only.
    storeInDatabase: true,
  },
});

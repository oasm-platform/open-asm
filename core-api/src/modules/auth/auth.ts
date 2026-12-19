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

/**
 * Sets the user's platform role from the role claim read at this SSO sign-in
 * (sso-registry.ts), when the provider has role sync on. Runs after the
 * account row is written and before the session is created, so the session
 * already carries the new role. The bot user is never touched.
 */
async function syncSsoRole(account: {
  providerId: string;
  accountId: string;
  userId: string;
}): Promise<void> {
  const role = takePendingRole(account.providerId, account.accountId);
  if (!role) return;
  const ctx = await (auth as Auth).$context;
  const user = await ctx.internalAdapter.findUserById(account.userId);
  const current = (user as { role?: string } | null)?.role;
  if (!user || current === role || current === Role.BOT) return;
  await ctx.internalAdapter.updateUser(account.userId, { role });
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
        // to it (better-auth links when the provider says the email is
        // verified). That hands the local account, possibly an admin, to
        // whoever controls that address at the provider, so it only happens
        // when the admin turned on linking for the provider. A new user has
        // no accounts yet: their own account is the first.
        before: async (account) => {
          const provider = getSsoProvider(account.providerId);
          if (!provider || provider.allowAccountLinking) return;
          const ctx = await (auth as Auth).$context;
          const existing = await ctx.internalAdapter.findAccounts(
            account.userId,
          );
          if (existing.length > 0) {
            // eslint-disable-next-line @typescript-eslint/only-throw-error
            throw new APIError('FORBIDDEN', {
              message: 'account not linked',
            });
          }
        },
        after: (account) => syncSsoRole(account),
      },
      // Each SSO sign-in updates the account's tokens, so the role follows
      // the provider's claim at every sign-in.
      update: { after: (account) => syncSsoRole(account) },
    },
    user: {
      create: {
        // Accounts made through public sign-up wait for an admin: they start
        // banned with PENDING_APPROVAL_REASON, and approving is unbanning.
        // Only HTTP calls carry a request, so the first-admin bootstrap
        // (`auth.api.signUpEmail`) and `/admin/create-user` are not affected.
        before: (user, ctx) =>
          Promise.resolve(
            ctx?.path === '/sign-up/email' && ctx.request
              ? {
                  data: {
                    ...user,
                    banned: true,
                    banReason: PENDING_APPROVAL_REASON,
                  },
                }
              : undefined,
          ),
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

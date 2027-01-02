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
import { createAuthMiddleware } from 'better-auth/api';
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
  guardSsoAccount,
  markNewSsoUser,
  syncSsoRole,
  type SsoHookContext,
} from './sso/sso-hooks';
import { ssoOAuthConfigs } from './sso/sso-registry';

// Redis for the session cache and the rate limiter. The connection is its
// own: this instance is built at import time, outside Nest DI, before
// RedisService.
const authRedis = createSessionRedis(process.env.REDIS_URL);
const trustedOrigins = resolveTrustedOrigins();
const RATE_LIMIT_WINDOW_SECONDS = 60;
const PASSWORD_RESET_RATE_LIMIT_WINDOW_SECONDS = 15 * 60;
const PASSWORD_RESET_RATE_LIMIT_MAX = 5;

// Same folders nestjs-i18n loads (app.module.ts), read here because this
// instance is built before Nest boots.
const SUPPORTED_LANGUAGES = readdirSync(join(__dirname, '../../i18n'), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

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
  // page. Its `/error` route redirects here as well, whoever links to it;
  // in OASM only the OAuth callback sends people there, so the console shows
  // these as a failed single sign-on. BASE_URL is the console's public URL;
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
    customRules: {
      '/request-password-reset': {
        window: PASSWORD_RESET_RATE_LIMIT_WINDOW_SECONDS,
        max: PASSWORD_RESET_RATE_LIMIT_MAX,
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    // A public sign-up starts pending approval, so it gets no session. With
    // this off better-auth also answers a taken email like a new one.
    autoSignIn: false,
    // AuthMailer wires the reset sender at boot; keep this in step with the
    // "The link expires in 1 hour" wording of the reset email template.
    resetPasswordTokenExpiresIn: 60 * 60,
    revokeSessionsOnPasswordReset: true,
  },
  // A public sign-up gets a link to confirm its email; an admin can approve
  // the account once it is confirmed (PendingApprovalHook). AuthMailer wires
  // the verification and password-reset senders at boot, using the mail server
  // from system settings.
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
          await guardSsoAccount(account, ctx as SsoHookContext);
        },
      },
    },
    session: {
      create: {
        before: async (session, ctx) => {
          await syncSsoRole(session.userId, ctx as SsoHookContext);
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
          const id = markNewSsoUser(ctx as SsoHookContext);
          if (id) return Promise.resolve({ data: { ...user, id } });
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
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== '/request-password-reset') return;

      const body = ctx.body as
        | { email?: unknown; redirectTo?: unknown }
        | null
        | undefined;
      const email = body?.email;
      if (typeof email !== 'string' || !email) return;
      const redirectTo = body?.redirectTo;
      if (redirectTo !== undefined) {
        // Let the endpoint answer invalid or untrusted redirectTo values for
        // every account, so a short-circuit cannot be used to enumerate users.
        if (typeof redirectTo !== 'string') return;
        if (
          redirectTo &&
          !ctx.context.isTrustedOrigin(redirectTo, { allowRelativePaths: true })
        ) {
          return;
        }
      }
      const found = await ctx.context.internalAdapter.findUserByEmail(email, {
        includeAccounts: true,
      });
      const hasCredential = found?.accounts.some(
        (account) => account.providerId === 'credential' && !!account.password,
      );
      if (
        !found ||
        !hasCredential ||
        (found.user as { role?: Role }).role === Role.BOT
      ) {
        // Mirror better-auth's own missing-user branch so ineligible requests
        // do not answer faster than ones that create a token.
        await ctx.context.internalAdapter.findVerificationValue(
          'dummy-verification-token',
        );
        return ctx.json({
          status: true,
          message:
            'If this email exists in our system, check your email for the reset link',
        });
      }
    }),
  },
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
  // `/oauth2/link` (attach an SSO account while signed in) is not offered by
  // the console; disabled so a refused link can't end on a raw JSON error.
  // Linking happens at sign-in, under the provider's allowAccountLinking.
  disabledPaths: [
    '/oauth2/link',
    '/admin/remove-user',
    '/admin/list-users',
    '/admin/get-user',
    '/delete-user',
    '/delete-user/callback',
    // Replaced by POST /api/password-confirmation, which enforces the
    // confirmation cookie's rate limits and binds the proof to the session.
    '/verify-password',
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

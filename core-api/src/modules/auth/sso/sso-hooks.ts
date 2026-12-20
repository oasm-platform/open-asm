import { Role } from '@/common/enums/enum';
import type { Auth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { randomUUID } from 'crypto';
import { getSsoProvider, takePendingRole } from './sso-registry';

/**
 * The better-auth database hooks behind single sign-on, wired in `auth.ts`.
 * Kept apart from the auth instance so they can be tested without it.
 */

/** What these hooks read from better-auth's endpoint context */
export type SsoHookContext = {
  path?: string;
  params?: Record<string, unknown>;
  context: Pick<Awaited<Auth['$context']>, 'internalAdapter' | 'logger'>;
} | null;

const isSsoCallback = (
  ctx: SsoHookContext,
): ctx is NonNullable<SsoHookContext> =>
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
 * user.create.before: on an SSO callback, the id the new user gets, recorded
 * so guardSsoAccount lets its first account through. Undefined elsewhere.
 */
export function markNewSsoUser(ctx: SsoHookContext): string | undefined {
  if (!isSsoCallback(ctx)) return undefined;
  // Refuse before the user row exists: refusing its account afterwards would
  // leave a user without accounts (the pg Pool adapter has no rollback).
  const providerId = ctx.params?.providerId;
  if (typeof providerId !== 'string' || !getSsoProvider(providerId)) {
    return refuseLink();
  }
  const id = randomUUID();
  const ids = newSsoUsers.get(ctx) ?? new Set<string>();
  ids.add(id);
  newSsoUsers.set(ctx, ids);
  return id;
}

/**
 * account.create.before. An SSO account may only be added to an existing
 * user when the admin turned on linking for its provider: better-auth links
 * by email, which hands the local account, possibly an admin, to whoever
 * controls that address at the provider. That holds for users without any
 * account too. A provider that is not loaded refuses, and the bot user never
 * gets an SSO account.
 */
export async function guardSsoAccount(
  account: { providerId: string; userId: string },
  ctx: SsoHookContext,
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
 * session.create.before. Sets the user's platform role from the role claim
 * read at this SSO sign-in (sso-registry.ts), when the provider has role sync
 * on. Plugin hooks run first, so the admin plugin has already refused banned
 * and pending users; the session is written after this, so it carries the
 * new role. A failure refuses the sign-in (redirect to the error URL)
 * instead of keeping a role the provider no longer grants.
 */
export async function syncSsoRole(
  userId: string,
  ctx: SsoHookContext,
): Promise<void> {
  if (!isSsoCallback(ctx)) return;
  const providerId = ctx.params?.providerId;
  if (typeof providerId !== 'string' || !getSsoProvider(providerId)?.roleSync) {
    return;
  }
  try {
    const { internalAdapter } = ctx.context;
    // A user can hold more than one identity at the same provider: the one
    // that just signed in is the one with a role waiting
    const accounts = await internalAdapter.findAccounts(userId);
    let role: Role | undefined;
    for (const account of accounts) {
      if (account.providerId !== providerId) continue;
      role = takePendingRole(providerId, account.accountId) ?? role;
    }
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

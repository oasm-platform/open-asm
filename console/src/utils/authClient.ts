import { createAuthClient } from 'better-auth/react';
import {
  adminClient,
  genericOAuthClient,
  inferAdditionalFields,
} from 'better-auth/client/plugins';
import type { User as BetterAuthUser } from 'better-auth';
import {
  hasPasswordConfirmationCode,
  requestPasswordConfirmation,
} from '@/lib/password-confirmation';

/**
 * Wraps fetch so a better-auth admin call refused with the shared
 * confirmation code prompts for the password (sharing the one dialog) and
 * retries once after success. A cancel keeps the original 403 response.
 */
async function fetchWithPasswordConfirmation(
  input: RequestInfo | URL,
  init?: RequestInit,
  retried = false,
): Promise<Response> {
  const retryInput = input instanceof Request ? input.clone() : input;
  const response = await fetch(input, init);
  if (retried || response.status !== 403) return response;

  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as unknown;
  if (!hasPasswordConfirmationCode(body)) return response;

  const confirmed = await requestPasswordConfirmation();
  if (!confirmed) return response;
  return fetchWithPasswordConfirmation(retryInput, init, true);
}

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  plugins: [
    adminClient(),
    genericOAuthClient(),
    inferAdditionalFields({
      user: { language: { type: 'string', required: false } },
    }),
  ],
  fetchOptions: {
    customFetchImpl: fetchWithPasswordConfirmation as typeof fetch,
  },
  // sessionOptions is supported at runtime by better-auth's session refresh
  // manager (see node_modules/better-auth/dist/client/session-refresh.mjs) but
  // is not exposed in the public typings, so we cast through unknown to keep
  // the rest of the client's inferred types intact (plugins, actions, etc.).
  ...({
    sessionOptions: {
      refetchOnWindowFocus: false,
      refetchInterval: 0,
    },
  } as unknown as Record<string, never>),
});

export const { useSession } = authClient;

/**
 * Re-reads the session into better-auth's store, the only session the app
 * reads (`useSession` and the router context). Resolves once the store holds
 * the server's answer.
 */
export const refetchSession = (): Promise<void> =>
  (
    authClient.$store.atoms.session.get() as { refetch: () => Promise<void> }
  ).refetch();

export type User = BetterAuthUser & {
  role: string;
  language?: string;
  banned?: boolean | null;
  banReason?: string | null;
  banExpires?: Date | null;
};

// True while a voluntary logout is in flight. Used to skip the session-expiry
// toast/redirect and the login redirect param that would otherwise land the
// user on a stale path (e.g. /workspaces/create) after re-login.
export let isVoluntaryLogout = false;
export const markVoluntaryLogout = () => {
  isVoluntaryLogout = true;
};
export const resetVoluntaryLogout = () => {
  isVoluntaryLogout = false;
};

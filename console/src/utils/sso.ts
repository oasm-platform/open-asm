import type { AxiosError } from 'axios';

/**
 * Where a single sign-on attempt lands. Absolute, since better-auth redirects
 * from the API's own callback URL. On failure better-auth appends its code as
 * `error` to the error URL; `sso=failed` tells it apart from an email
 * verification error on the same page.
 */
export const ssoCallbackURLs = (redirect: string) => {
  const errorURL = new URL('/login', window.location.origin);
  errorURL.searchParams.set('sso', 'failed');
  if (redirect !== '/') errorURL.searchParams.set('redirect', redirect);
  return {
    callbackURL: new URL(redirect, window.location.origin).toString(),
    errorCallbackURL: errorURL.toString(),
  };
};

/**
 * The `error` param, shown in the alert, only when it looks like a code.
 * Anyone can craft a /login link, so free text ("call support at …") is
 * never shown inside the app's own message.
 */
export const ssoErrorCode = (code?: string): string =>
  code && /^[\w'-]{1,64}$/.test(code) ? code : 'unknown';

/** better-auth's error code from the callback, as a dictionary key */
export const ssoErrorKey = (code?: string): string => {
  const normalized = (code ?? '').toLowerCase();
  if (
    normalized.includes('account_not_linked') ||
    normalized.includes('unable_to_link_account')
  ) {
    return 'auth.sso.error.accountNotLinked';
  }
  if (
    normalized.includes('user_info_is_missing') ||
    normalized === 'access_denied'
  ) {
    return 'auth.sso.error.noAccess';
  }
  if (normalized.includes('signup_disabled')) {
    return 'auth.sso.error.signUpDisabled';
  }
  if (normalized.includes('not_active') || normalized.includes('banned')) {
    return 'auth.sso.error.inactive';
  }
  return 'auth.sso.error.generic';
};

/** Logo the platform ships for a provider type (the API serves `/static`) */
export const ssoTypeIconUrl = (type: string): string | null =>
  /^[a-z0-9-]{1,40}$/.test(type) ? `/api/static/images/sso/${type}.svg` : null;

/** The API's own reason for a failed admin request, or the fallback */
export const apiErrorMessage = (error: unknown, fallback: string): string => {
  const message = (error as AxiosError<{ message?: string | string[] }>)
    .response?.data?.message;
  return (Array.isArray(message) ? message.join(', ') : message) || fallback;
};

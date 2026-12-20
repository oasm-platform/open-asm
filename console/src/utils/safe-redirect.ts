/**
 * In-app path to land on after sign-in or sign-up, '/' by default. Only in-app
 * paths pass: an absolute URL (e.g. http://...) would be parsed as a router
 * path and 404, and a protocol-relative URL ('//host') would be an open
 * redirect. The path is resolved against this origin the way the browser
 * would (which drops tabs and newlines and reads a backslash as a slash), and refused
 * when it lands anywhere else; the SSO callback URL is made absolute from it.
 */
export const safeRedirectPath = (redirect?: string): string => {
  if (!redirect?.startsWith('/')) return '/';
  try {
    const { origin } = window.location;
    const url = new URL(redirect, origin);
    if (url.origin !== origin) return '/';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
};

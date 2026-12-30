/** The two `.env` variables that turn control plane mode on. */
export interface ControlPlaneEnv {
  CONTROL_PLANE_API_URL?: string;
  CONTROL_PLANE_SECRET?: string;
}

export interface ControlPlaneConfig {
  /** Without a trailing slash. */
  apiUrl: string;
  secret: string;
}

const MIN_SECRET_LENGTH = 32;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Null when both are empty. Throws on anything half or wrongly set, naming the
 * variable and never its value: running as CE by mistake would scan for free.
 */
export function readControlPlaneConfig(env: ControlPlaneEnv): ControlPlaneConfig | null {
  const apiUrl = env.CONTROL_PLANE_API_URL?.trim() ?? '';
  const secret = env.CONTROL_PLANE_SECRET?.trim() ?? '';

  if (!apiUrl && !secret) return null;
  if (!apiUrl) {
    throw new Error('CONTROL_PLANE_API_URL is missing: set it together with CONTROL_PLANE_SECRET, or neither');
  }
  if (!secret) {
    throw new Error('CONTROL_PLANE_SECRET is missing: set it together with CONTROL_PLANE_API_URL, or neither');
  }

  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('CONTROL_PLANE_API_URL must be an http(s) URL');
  }
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
    throw new Error('CONTROL_PLANE_API_URL must use https outside localhost');
  }
  // The URL is stored in the database and paths are appended to it
  // In the text: `URL` reports a bare trailing `?` or `#` as empty
  if (url.username || url.password || /[?#]/.test(apiUrl)) {
    throw new Error('CONTROL_PLANE_API_URL must not carry credentials, a query or a fragment');
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`CONTROL_PLANE_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }

  return { apiUrl: apiUrl.replace(/\/+$/, ''), secret };
}

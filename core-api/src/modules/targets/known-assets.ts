import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { canonicalIp } from '@/common/utils/ip-classification.util';

/** In-process target event that starts the resolve-only DNS workflow. */
export const KNOWN_ASSETS_IMPORT_EVENT = 'target.domain.known-assets-import';

export type KnownHostProblem =
  | 'invalid_host'
  | 'ip_not_allowed'
  | 'wildcard_not_allowed';

export type NormalizedKnownHost =
  | { host: string }
  | { problem: KnownHostProblem };

export type KnownAssetRowProblem =
  | KnownHostProblem
  | 'outside_target_domain'
  | 'invalid_ip';

export interface PreparedKnownAssetRow {
  index: number;
  /** Original host input text (empty for a non-string/malformed item). */
  value: string;
  host?: string;
  ip?: string;
  problem?: KnownAssetRowProblem;
}

/**
 * Normalizes and validates import rows against the target apex. Pure: no DB,
 * no throwing on malformed rows. Items are expected to be objects (the DTO
 * rejects arrays/null), but the accessors stay defensive for direct callers.
 */
export function prepareKnownAssetRows(
  items: ReadonlyArray<{ host?: unknown; ip?: unknown }>,
  apex: string,
): PreparedKnownAssetRow[] {
  return items.map((item, index) => {
    const rawHost = item?.host;
    const value = typeof rawHost === 'string' ? rawHost : '';
    const normalized = normalizeKnownHostInput(value);
    if ('problem' in normalized) {
      return { index, value, problem: normalized.problem };
    }
    const host = normalized.host;
    if (!isHostUnderApex(host, apex)) {
      return { index, value, host, problem: 'outside_target_domain' };
    }
    const rawIp = typeof item?.ip === 'string' ? item.ip.trim() : '';
    if (rawIp) {
      const ip = normalizeKnownIp(rawIp);
      if (!ip) return { index, value, host, problem: 'invalid_ip' };
      return { index, value, host, ip };
    }
    return { index, value, host };
  });
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Canonical form of a stored hostname for comparison: lower-case, IDN
 * converted, no trailing dot. Returns null when the value is not a hostname.
 */
export function normalizeKnownHostValue(value: string): string | null {
  const raw = value.trim().replace(/\.$/, '');
  if (raw === '') return null;
  let ascii: string;
  try {
    ascii = domainToASCII(raw).toLowerCase();
  } catch {
    return null;
  }
  if (ascii === '' || ascii.length > 253 || ascii.endsWith('.')) return null;
  if (ascii.split('.').some((label) => !HOST_LABEL.test(label))) return null;
  return ascii;
}

/**
 * Normalizes one known-asset input row. An HTTP(S) URL contributes its
 * hostname; a bare hostname is accepted as-is. IPs, wildcards and hostnames
 * with input syntax outside those two forms are rejected.
 */
export function normalizeKnownHostInput(value: string): NormalizedKnownHost {
  const raw = value.trim();
  if (raw === '') return { problem: 'invalid_host' };
  if (isIP(raw) !== 0) return { problem: 'ip_not_allowed' };

  let candidate = raw;
  if (raw.includes('://')) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { problem: 'invalid_host' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { problem: 'invalid_host' };
    }
    candidate = url.hostname;
    if (candidate.startsWith('[') && candidate.endsWith(']')) {
      candidate = candidate.slice(1, -1);
    }
    if (isIP(candidate) !== 0) return { problem: 'ip_not_allowed' };
    if (candidate.includes('*')) return { problem: 'wildcard_not_allowed' };
  } else {
    if (raw.includes('*')) return { problem: 'wildcard_not_allowed' };
    if (/[\s/:?#@\\]/.test(raw)) return { problem: 'invalid_host' };
  }

  const host = normalizeKnownHostValue(candidate);
  if (!host) return { problem: 'invalid_host' };
  return { host };
}

/** Whether a canonical hostname is the apex itself or below it. */
export function isHostUnderApex(host: string, apex: string): boolean {
  return host === apex || host.endsWith(`.${apex}`);
}

/** Canonical IP for an optional known `host,ip` pair; null when invalid. */
export function normalizeKnownIp(value: string): string | null {
  return canonicalIp(value.trim());
}

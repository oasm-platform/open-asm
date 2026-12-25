/** Defensive readers for third-party JSON: never trust a field's type. */

export type Json = Record<string, unknown>;

export const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : {};

export const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

export const records = (value: unknown): Json[] =>
  asArray(value).map(asRecord);

export function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function num(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/** Unique, non-empty, in first-seen order, at most `max`. */
export function uniq(values: (string | undefined)[], max = Infinity): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

/** `CWE-79` from "CWE-79", "CWE-79 Cross-site Scripting" or "79"; else undefined. */
export function normalizeCwe(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /CWE-(\d+)/i.exec(value) ?? /^(\d+)$/.exec(value.trim());
  return match ? `CWE-${match[1]}` : undefined;
}

/** English text of a `[{ lang, value }]` list, else the first one. */
export function englishText(
  list: unknown,
  valueKey = 'value',
): string | undefined {
  const items = records(list);
  const english =
    items.find((item) => str(item.lang)?.toLowerCase().startsWith('en')) ??
    items[0];
  return english ? str(english[valueKey]) : undefined;
}

/** ISO-8601 with a zone; NVD leaves the `Z` off its UTC times. */
export function isoDate(value: unknown): string | undefined {
  const text = str(value);
  if (!text) return undefined;
  const withZone = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)
    ? `${text}Z`
    : text;
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** CVSS version from a vector string prefix (`CVSS:3.1/…`), `2.0` for bare v2 vectors. */
export function cvssVersionOf(vector: string): string {
  const match = /^CVSS:(\d\.\d)\//.exec(vector);
  return match ? match[1] : '2.0';
}

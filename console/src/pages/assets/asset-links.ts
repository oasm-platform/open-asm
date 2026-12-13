// Building the `q` of a link into /assets (dashboard cards, run details...). Links never spell the syntax by hand, so
// a value with a space, comma or colon is quoted the way the filter bar would write it.
import { quoteValue, serializeQuery } from '@/components/filter-bar/query-language';
import { ASSET_FILTER_FIELDS } from './asset-filter-fields';

/** `qualifier:a,b` for one or more plain values. */
export const assetTerm = (qualifier: string, ...values: string[]): string => `${qualifier}:${values.map(quoteValue).join(',')}`;

/** The whole text as one quoted phrase: whatever is inside (`host:x`, a dash, a quote) is text, never a term. */
const quotePhrase = (text: string): string => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Free text for the list's own search (ILIKE), quoted where a word would otherwise read as a qualifier. A text that
 * does not survive the round trip (control characters, too long) is sent as one quoted phrase rather than raw, where
 * a `host:x` inside it would become a filter the caller never asked for.
 */
export function assetText(text: string): string {
  const serialized = serializeQuery(undefined, text, ASSET_FILTER_FIELDS);
  return serialized.ok ? serialized.q : quotePhrase(text);
}

// What no search term, filter value or label has a use for:
//  - C0 / C1 controls (\p{Cc}) except TAB: NUL breaks Postgres text, the rest pollutes logs, CSV exports and terminals;
//  - U+2028 / U+2029 (line and paragraph separators): split lines in JSON-in-JS, logs and spreadsheets;
//  - bidi embeddings, overrides and isolates (U+202A-U+202E, U+2066-U+2069): "Trojan Source" spoofing of what a reviewer reads;
//  - lone surrogates (\p{Cs}): not valid Unicode, Postgres rejects the UTF-8 they encode to.
// Deliberately NOT rejected: ZWJ / ZWNJ and the other format characters (they are part of emoji sequences and of
// Persian, Indic and Arabic-script text), the bidi marks LRM / RLM, variation selectors, combining marks.
const UNSAFE_TEXT = /(?!\t)[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069\p{Cs}]/u;

/** True when the string holds a character the text-hygiene rule rejects (see above). */
export const hasUnsafeTextChars = (value: string): boolean => UNSAFE_TEXT.test(value);

/** The text-hygiene rule as a positive predicate: `isSafeText` and the filter-tree value check share it. */
export const isCleanText = (value: string): boolean => !hasUnsafeTextChars(value);

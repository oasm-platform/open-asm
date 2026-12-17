/** Characters that make a spreadsheet read a cell as a formula (OWASP CSV injection). */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * One RFC 4180 CSV field, safe to open in a spreadsheet:
 * - always double-quoted, embedded `"` doubled;
 * - a leading `=`, `+`, `-`, `@`, TAB or CR gets a `'` prefix so the cell
 *   stays text and cannot run as a formula;
 * - CR/LF inside the value become a space, so a value cannot start a new row.
 * `null` and `undefined` give an empty quoted cell; other non-strings go
 * through `String()`.
 */
export const csvCell = (
  value: string | number | boolean | bigint | null | undefined,
): string => {
  if (value === null || value === undefined) return '""';
  let text = typeof value === 'string' ? value : String(value);
  if (typeof value === 'string' && FORMULA_LEAD.test(text)) {
    text = `'${text}`;
  }
  text = text.replace(/\r\n|\r|\n/g, ' ').replace(/"/g, '""');
  return `"${text}"`;
};

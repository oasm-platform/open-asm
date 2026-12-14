export const PROXY_IMPORT_MAX_BYTES = 1_048_576;
// Mirrors the server's cap on proxies per workspace
export const PROXY_IMPORT_MAX_ENTRIES = 50;

// headers is JSON-only: a list of name/value pairs has no flat CSV form
const CSV_COLUMNS = ['name', 'protocol', 'host', 'port', 'username', 'password'];

export type ProxyImportFormat = 'json' | 'csv';

export type ProxyImportParseError =
  | 'invalidJson'
  | 'notArray'
  | 'invalidCsv'
  | 'unknownColumn'
  | 'empty'
  | 'tooMany';

export type ProxyImportParse =
  | { ok: true; proxies: unknown[] }
  | { ok: false; error: Exclude<ProxyImportParseError, 'unknownColumn'> }
  | { ok: false; error: 'unknownColumn'; column: string };

export function proxyImportFormat(file: File): ProxyImportFormat {
  return file.name.toLowerCase().endsWith('.csv') || file.type === 'text/csv' ? 'csv' : 'json';
}

/** Checks only the file's shape; each entry is validated by the server. */
export function parseProxyImportFile(text: string, format: ProxyImportFormat): ProxyImportParse {
  const parsed = format === 'csv' ? parseCsvEntries(text) : parseJsonEntries(text);
  if (!parsed.ok) return parsed;
  if (parsed.proxies.length === 0) return { ok: false, error: 'empty' };
  if (parsed.proxies.length > PROXY_IMPORT_MAX_ENTRIES) return { ok: false, error: 'tooMany' };
  return parsed;
}

function parseJsonEntries(text: string): ProxyImportParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalidJson' };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: 'notArray' };
  return { ok: true, proxies: parsed };
}

function parseCsvEntries(text: string): ProxyImportParse {
  const rows = parseCsv(text.replace(/^\uFEFF/, ''));
  if (!rows) return { ok: false, error: 'invalidCsv' };
  const [header, ...body] = rows.filter((row) => !(row.length === 1 && row[0] === ''));
  if (!header) return { ok: false, error: 'empty' };

  const columns = header.map((cell) => cell.trim().toLowerCase());
  const unknown = columns.find((column) => !CSV_COLUMNS.includes(column));
  if (unknown !== undefined) return { ok: false, error: 'unknownColumn', column: unknown };
  if (new Set(columns).size !== columns.length) return { ok: false, error: 'invalidCsv' };
  if (body.some((row) => row.length !== columns.length)) return { ok: false, error: 'invalidCsv' };

  return { ok: true, proxies: body.map((row) => toEntry(columns, row)) };
}

// An empty cell means "not set"; other cells are kept as written so the
// server reports them, except a numeric port, which the DTO wants as a number
function toEntry(columns: string[], row: string[]): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  columns.forEach((column, i) => {
    const cell = row[i];
    if (cell === '') return;
    entry[column] = column === 'port' && /^\d+$/.test(cell.trim()) ? Number(cell) : cell;
  });
  return entry;
}

/** RFC 4180 rows, or null on an unterminated or misplaced quote. */
function parseCsv(text: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let cellStart = true;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        const next = text[i + 1];
        if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') return null;
      }
    } else if (ch === '"') {
      if (!cellStart) return null;
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
      cellStart = true;
      continue;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      cellStart = true;
      continue;
    } else {
      cell += ch;
    }
    cellStart = false;
  }
  if (quoted) return null;
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

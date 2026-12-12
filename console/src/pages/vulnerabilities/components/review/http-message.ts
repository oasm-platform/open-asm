/**
 * Reads the free-form request/response strings an agent attaches as evidence.
 * They range from a full raw HTTP message to a one-liner such as
 * `GET /orders?id=1` or `200 in 5.02 s`, so every field is optional and
 * anything that is not recognisably HTTP falls back to `kind: 'text'`.
 */

export interface HttpHeader {
  name: string;
  value: string;
}

export interface HttpMessage {
  kind: 'request' | 'response' | 'text';
  raw: string;
  method?: string;
  /** Request target as sent, query string included. */
  target?: string;
  version?: string;
  status?: number;
  /** Rest of the status line: a reason phrase ("OK") or a timing note ("in 5.02 s"). */
  note?: string;
  headers: HttpHeader[];
  body: string;
}

// Evidence is agent-written text, so every pattern here must stay linear on a
// long line. Two things keep it so: no lazy group followed by `\s*$`, and the
// `s` flag on every pattern that ends in `.`. Without `s`, `.` stops at
// U+2028/U+2029 but `\s` matches them, so a run of spaces followed by one of
// those characters makes the engine retry every split point (quadratic).
const REQUEST_LINE =
  /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)\s+(.+)$/s;
const VERSION_TAIL = /\s(HTTP\/\d(?:\.\d)?)$/;
const STATUS_LINE = /^(?:(HTTP\/\d(?:\.\d)?)\s+)?([1-5]\d\d)(?:\s+(.*))?$/s;
const HEADER_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*)$/s;

/** Splits header lines off the front, then the body after the blank line. */
function readHeadersAndBody(lines: string[]): Pick<HttpMessage, 'headers' | 'body'> {
  const headers: HttpHeader[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const match = HEADER_LINE.exec(lines[i]);
    if (!match) break;
    headers.push({ name: match[1], value: match[2].trim() });
  }
  if (lines[i] === '') i++;
  return { headers, body: lines.slice(i).join('\n').trim() };
}

/**
 * `expect` is the role of the slot the text was filed under. An agent often
 * puts prose such as `GET /q?x=1 <-- echoed verbatim` in a response slot; that
 * is a note, not a request, so a message of the other kind reads as text.
 */
export function parseHttpMessage(
  raw: string,
  expect?: 'request' | 'response',
): HttpMessage {
  const message = parseStructured(raw);
  return expect && message.kind !== 'text' && message.kind !== expect
    ? { kind: 'text', raw, headers: [], body: raw.trim() }
    : message;
}

function parseStructured(raw: string): HttpMessage {
  // Blank lines before the start line (agents often lead with one) are not it.
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .split('\n');
  const first = (lines[0] ?? '').trim();
  const rest = lines.slice(1);

  const request = REQUEST_LINE.exec(first);
  if (request) {
    const withVersion = VERSION_TAIL.exec(request[2]);
    return {
      kind: 'request',
      raw,
      method: request[1],
      target: withVersion
        ? request[2].slice(0, withVersion.index).trimEnd()
        : request[2],
      version: withVersion?.[1],
      ...readHeadersAndBody(rest),
    };
  }

  const response = STATUS_LINE.exec(first);
  if (response) {
    return {
      kind: 'response',
      raw,
      version: response[1],
      status: Number(response[2]),
      note: response[3]?.trim() || undefined,
      ...readHeadersAndBody(rest),
    };
  }

  return { kind: 'text', raw, headers: [], body: raw.trim() };
}

export interface FormattedBody {
  text: string;
  language: 'json' | 'html' | null;
}

const isSpace = (ch: string) => /\s/.test(ch);

/**
 * Indentation grows with depth, so the output of a body nested n levels deep
 * is O(length × n) characters. Real bodies stay far below this; past it the
 * body is shown as written rather than blown up.
 */
const MAX_JSON_DEPTH = 32;

/**
 * Re-indents JSON text without parsing it back out. `JSON.parse` followed by
 * `stringify` would change what a reviewer reads: integers past 2^53 lose
 * digits, duplicate keys collapse and `<` escapes are rewritten, all of
 * which matter when the body is evidence. Only whitespace outside strings
 * changes here. The input must already be valid JSON. Returns null when it
 * nests deeper than `MAX_JSON_DEPTH`.
 */
function indentJson(text: string): string | null {
  let out = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  const pad = () => '  '.repeat(depth);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    switch (ch) {
      case '"':
        inString = true;
        out += ch;
        break;
      case '{':
      case '[': {
        let next = i + 1;
        while (next < text.length && isSpace(text[next])) next++;
        if (text[next] === (ch === '{' ? '}' : ']')) {
          out += ch + text[next]; // empty container stays on one line
          i = next;
        } else {
          depth++;
          if (depth > MAX_JSON_DEPTH) return null;
          out += `${ch}\n${pad()}`;
        }
        break;
      }
      case '}':
      case ']':
        depth--;
        out += `\n${pad()}${ch}`;
        break;
      case ',':
        out += `,\n${pad()}`;
        break;
      case ':':
        out += ': ';
        break;
      default:
        if (!isSpace(ch)) out += ch;
    }
  }
  return out;
}

/** Pretty-prints JSON and flags markup so the viewer can colour it. */
export function formatBody(body: string): FormattedBody {
  const trimmed = body.trim();
  if (/^[[{]/.test(trimmed)) {
    try {
      JSON.parse(trimmed); // validity only; the text shown is never re-serialised
      const indented = indentJson(trimmed);
      if (indented !== null) return { text: indented, language: 'json' };
    } catch {
      // Not valid JSON (cut off, or a template): show it as written.
    }
  }
  if (/^<(?:!doctype|\?xml|[a-z])/i.test(trimmed)) {
    return { text: trimmed, language: 'html' };
  }
  return { text: body, language: null };
}

const safeDecode = (value: string) => {
  const spaced = value.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
};

/** A request target split into its path and decoded query parameters. */
export function splitTarget(target: string): {
  path: string;
  params: HttpHeader[];
} {
  const withoutHash = target.split('#')[0];
  const at = withoutHash.indexOf('?');
  if (at === -1) return { path: withoutHash, params: [] };
  const params = withoutHash
    .slice(at + 1)
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      return eq === -1
        ? { name: safeDecode(pair), value: '' }
        : {
            name: safeDecode(pair.slice(0, eq)),
            value: safeDecode(pair.slice(eq + 1)),
          };
    });
  return { path: withoutHash.slice(0, at), params };
}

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
// long first line: no lazy group followed by `\s*$` or `\s+...$`. The first
// line is trimmed before matching, so no trailing-space handling is needed.
const REQUEST_LINE =
  /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)\s+(.+)$/;
const VERSION_TAIL = /\s(HTTP\/\d(?:\.\d)?)$/;
const STATUS_LINE = /^(?:(HTTP\/\d(?:\.\d)?)\s+)?([1-5]\d\d)(?:\s+(.*))?$/;
const HEADER_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*)$/;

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
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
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

/** Pretty-prints JSON and flags markup so the viewer can colour it. */
export function formatBody(body: string): FormattedBody {
  const trimmed = body.trim();
  if (/^[[{]/.test(trimmed)) {
    try {
      return {
        text: JSON.stringify(JSON.parse(trimmed), null, 2),
        language: 'json',
      };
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

import { describe, expect, it } from 'vitest';
import {
  formatBody,
  parseHttpMessage,
  splitTarget,
} from '@/pages/vulnerabilities/components/review/http-message';

describe('parseHttpMessage', () => {
  it('reads a one-line request without a version', () => {
    const m = parseHttpMessage("GET /orders?id=1' AND SLEEP(5)-- -");
    expect(m).toMatchObject({
      kind: 'request',
      method: 'GET',
      target: "/orders?id=1' AND SLEEP(5)-- -",
      headers: [],
      body: '',
    });
  });

  it('reads a full raw request with version, headers and body', () => {
    const m = parseHttpMessage(
      'POST /login HTTP/1.1\r\nHost: shop.test\r\nContent-Type: application/json\r\n\r\n{"user":"a"}',
    );
    expect(m.kind).toBe('request');
    expect(m.method).toBe('POST');
    expect(m.target).toBe('/login');
    expect(m.version).toBe('HTTP/1.1');
    expect(m.headers).toEqual([
      { name: 'Host', value: 'shop.test' },
      { name: 'Content-Type', value: 'application/json' },
    ]);
    expect(m.body).toBe('{"user":"a"}');
  });

  it('reads a status line with a timing note', () => {
    expect(parseHttpMessage('200 in 5.02 s')).toMatchObject({
      kind: 'response',
      status: 200,
      note: 'in 5.02 s',
    });
  });

  it('reads a full raw response', () => {
    const m = parseHttpMessage(
      'HTTP/1.1 500 Internal Server Error\nServer: nginx\n\nSQL syntax error',
    );
    expect(m).toMatchObject({
      kind: 'response',
      version: 'HTTP/1.1',
      status: 500,
      note: 'Internal Server Error',
      headers: [{ name: 'Server', value: 'nginx' }],
      body: 'SQL syntax error',
    });
  });

  it('keeps a body that follows the start line without a blank line', () => {
    const m = parseHttpMessage('200 OK\nplain text, not a header');
    expect(m.headers).toEqual([]);
    expect(m.body).toBe('plain text, not a header');
  });

  it('reads prose filed in the response slot as text, not as a request', () => {
    const note = "GET /q?x=<b>mark</b> HTTP/1.1 <-- echoed verbatim";
    expect(parseHttpMessage(note, 'response')).toMatchObject({
      kind: 'text',
      body: note,
    });
    expect(parseHttpMessage(note, 'request').kind).toBe('request');
  });

  it('reads a status line filed in the request slot as text', () => {
    expect(parseHttpMessage('200 OK', 'request').kind).toBe('text');
  });

  it('stays linear on a very long first line of spaces', () => {
    const started = performance.now();
    const m = parseHttpMessage(`GET ${' '.repeat(200_000)}x ${' '.repeat(200_000)}HTTP/1.1`);
    expect(m.kind).toBe('request');
    expect(m.version).toBe('HTTP/1.1');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('stays linear when a run of spaces ends in U+2028 (dot does not match it)', () => {
    const spaces = ' '.repeat(40_000);
    const started = performance.now();
    parseHttpMessage(`GET${spaces}x y`);
    parseHttpMessage(`200${spaces}x y`);
    parseHttpMessage(`GET /\nX-A:${spaces}x y`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('skips blank lines before the start line', () => {
    expect(parseHttpMessage('\n  \n200 OK')).toMatchObject({
      kind: 'response',
      status: 200,
    });
  });

  it('falls back to text for anything else', () => {
    expect(parseHttpMessage('timed out waiting for the server')).toMatchObject({
      kind: 'text',
      body: 'timed out waiting for the server',
    });
  });
});

describe('formatBody', () => {
  it('pretty-prints valid JSON', () => {
    expect(formatBody('{"a":1}')).toEqual({
      text: '{\n  "a": 1\n}',
      language: 'json',
    });
  });

  it('changes only whitespace: big integers, duplicate keys and escapes survive', () => {
    const body = '{"id":12345678901234567890,"a":1,"a":2,"s":"<\\u003c>{[,:]}\\"","e":[],"o":{}}';
    const { text } = formatBody(body);
    // Same tokens in the same order once the added whitespace is removed.
    expect(text.replace(/\s+(?=(?:[^"]|"(?:\\.|[^"\\])*")*$)/g, '')).toBe(body);
    expect(text).toContain('12345678901234567890');
    expect(text.match(/"a": /g)).toHaveLength(2);
    expect(text).toContain('"e": []');
    expect(text).toContain('"o": {}');
  });

  it('shows a body nested past the depth limit as written', () => {
    const deep = '['.repeat(500) + ']'.repeat(500);
    expect(formatBody(deep)).toEqual({ text: deep, language: null });
  });

  it('keeps invalid JSON as written', () => {
    expect(formatBody('{"a":')).toEqual({ text: '{"a":', language: null });
  });

  it('flags markup', () => {
    expect(formatBody('<html><body>x</body></html>').language).toBe('html');
  });
});

describe('splitTarget', () => {
  it('splits and decodes query parameters', () => {
    expect(splitTarget('/s?q=a%20b&flag&x=1+2#top')).toEqual({
      path: '/s',
      params: [
        { name: 'q', value: 'a b' },
        { name: 'flag', value: '' },
        { name: 'x', value: '1 2' },
      ],
    });
  });

  it('survives a malformed escape', () => {
    expect(splitTarget('/s?q=%E0%A4%A').params).toEqual([
      { name: 'q', value: '%E0%A4%A' },
    ]);
  });

  it('has no params without a query string', () => {
    expect(splitTarget('/health')).toEqual({ path: '/health', params: [] });
  });
});

import { describe, expect, it } from 'vitest';
import { PROXY_IMPORT_MAX_ENTRIES, parseProxyImportFile, proxyImportFormat } from './proxy-import';

describe('parseProxyImportFile', () => {
  describe('json', () => {
    it.each([
      ['{', 'invalidJson'],
      ['{}', 'notArray'],
      ['"x"', 'notArray'],
      ['[]', 'empty'],
      [
        JSON.stringify(Array.from({ length: PROXY_IMPORT_MAX_ENTRIES + 1 }, () => ({}))),
        'tooMany',
      ],
    ])('refuses %s as %s', (text, error) => {
      expect(parseProxyImportFile(text, 'json')).toEqual({ ok: false, error });
    });

    it('returns the entries as they are', () => {
      expect(parseProxyImportFile('[{"name":"a"}]', 'json')).toEqual({
        ok: true,
        proxies: [{ name: 'a' }],
      });
    });

    it('accepts the maximum number of entries', () => {
      const text = JSON.stringify(Array.from({ length: PROXY_IMPORT_MAX_ENTRIES }, () => ({})));
      expect(parseProxyImportFile(text, 'json')).toMatchObject({ ok: true });
    });
  });

  describe('csv', () => {
    it('maps rows to entries by header and turns a numeric port into a number', () => {
      const text =
        'name,protocol,host,port,username,password\n' +
        'A,http,a.example.com,8080,alice,pw\n' +
        'B,socks5,b.example.com,1080,,\n';
      expect(parseProxyImportFile(text, 'csv')).toEqual({
        ok: true,
        proxies: [
          {
            name: 'A',
            protocol: 'http',
            host: 'a.example.com',
            port: 8080,
            username: 'alice',
            password: 'pw',
          },
          { name: 'B', protocol: 'socks5', host: 'b.example.com', port: 1080 },
        ],
      });
    });

    it('keeps a non-numeric port as text so the server reports it', () => {
      const res = parseProxyImportFile('name,port\nA,80a\n', 'csv');
      expect(res).toEqual({ ok: true, proxies: [{ name: 'A', port: '80a' }] });
    });

    it('reads quoted cells, escaped quotes, CRLF, a BOM and header case', () => {
      const text =
        '\uFEFFName,Host,Password\r\n"Office, HQ",h.example.com,"p""w,1"\r\n';
      expect(parseProxyImportFile(text, 'csv')).toEqual({
        ok: true,
        proxies: [{ name: 'Office, HQ', host: 'h.example.com', password: 'p"w,1' }],
      });
    });

    it('keeps spaces inside a password', () => {
      const res = parseProxyImportFile('name,password\nA, p w \n', 'csv');
      expect(res).toEqual({ ok: true, proxies: [{ name: 'A', password: ' p w ' }] });
    });

    it('skips blank lines', () => {
      const res = parseProxyImportFile('name\n\nA\n\n', 'csv');
      expect(res).toEqual({ ok: true, proxies: [{ name: 'A' }] });
    });

    it.each([
      ['name\n"A\n', 'invalidCsv'],
      ['name,host\nA\n', 'invalidCsv'],
      ['name,host\nA,b,c\n', 'invalidCsv'],
      ['name,name\nA,B\n', 'invalidCsv'],
      ['name,headers\nA,x\n', 'unknownColumn'],
      ['name,passwrd\nA,x\n', 'unknownColumn'],
      ['', 'empty'],
      ['name,host\n', 'empty'],
      [`name\n${'A\n'.repeat(PROXY_IMPORT_MAX_ENTRIES + 1)}`, 'tooMany'],
    ])('refuses %j as %s', (text, error) => {
      expect(parseProxyImportFile(text, 'csv')).toMatchObject({ ok: false, error });
    });

    it('names the unknown column', () => {
      expect(parseProxyImportFile('name,passwrd\nA,x\n', 'csv')).toEqual({
        ok: false,
        error: 'unknownColumn',
        column: 'passwrd',
      });
    });
  });
});

describe('proxyImportFormat', () => {
  it.each([
    ['proxies.csv', '', 'csv'],
    ['PROXIES.CSV', '', 'csv'],
    ['export', 'text/csv', 'csv'],
    ['proxies.json', 'application/json', 'json'],
    ['proxies', '', 'json'],
  ])('reads %s (%s) as %s', (name, type, format) => {
    expect(proxyImportFormat(new File([''], name, { type }))).toBe(format);
  });
});

import { candidateSignature, factSignature, normalizeSignatureText } from './signature';

describe('normalizeSignatureText', () => {
  it('applies NFKC, lower-cases and collapses whitespace', () => {
    expect(normalizeSignatureText('  Ｈｏｓｔ:  API.Example.COM \n')).toBe('host: api.example.com');
  });
});

describe('factSignature', () => {
  it('uses the normalized key when there is one, whatever the value says', () => {
    const a = factSignature({ key: 'Host:API.example.com', value: 'runs nginx' });
    const b = factSignature({ key: ' host:api.example.com ', value: 'something else' });
    expect(a).toBe('fact:host:api.example.com');
    expect(b).toBe(a);
  });

  it('hashes the normalized value when there is no key', () => {
    const a = factSignature({ value: 'Port 443  is OPEN' });
    expect(a).toMatch(/^fact:[0-9a-f]{32}$/);
    expect(factSignature({ value: 'port 443 is open' })).toBe(a);
    expect(factSignature({ value: 'port 80 is open' })).not.toBe(a);
  });

  it('treats a blank key as no key', () => {
    expect(factSignature({ key: '   ', value: 'x' })).toBe(factSignature({ value: 'x' }));
  });
});

describe('candidateSignature', () => {
  const base = { assetIds: ['b', 'a'], class: 'CWE-79', title: 'Reflected XSS in q', location: 'https://x.test/search' };

  it('is stable under asset order, case and spacing', () => {
    const sig = candidateSignature(base);
    expect(sig).toMatch(/^cand:[0-9a-f]{32}$/);
    expect(candidateSignature({ ...base, assetIds: ['a', 'b', 'a'], class: ' cwe-79 ', location: 'HTTPS://X.test/search ' })).toBe(sig);
  });

  it('prefers the class over the title, and falls back to the title', () => {
    expect(candidateSignature({ ...base, title: 'Another wording' })).toBe(candidateSignature(base));
    const noClass = { ...base, class: undefined };
    expect(candidateSignature(noClass)).not.toBe(candidateSignature(base));
    expect(candidateSignature({ ...noClass, title: ' REFLECTED  xss in q ' })).toBe(candidateSignature(noClass));
  });

  it('differs for another asset set or another location', () => {
    expect(candidateSignature({ ...base, assetIds: ['a'] })).not.toBe(candidateSignature(base));
    expect(candidateSignature({ ...base, location: 'https://x.test/login' })).not.toBe(candidateSignature(base));
  });
});

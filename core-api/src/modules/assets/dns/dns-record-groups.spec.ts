import { buildDnsRecordGroups } from './dns-record-groups';
import type { DnsKnowledge } from './dns-knowledge';

/** A tiny knowledge base: every outcome below must come from this data, not from code. */
const knowledge: DnsKnowledge = {
  typeOrder: ['A', 'AAAA', 'NS', 'TXT'],
  geoTypes: ['A', 'AAAA'],
  hostProviders: {
    types: ['NS', 'MX'],
    rules: [
      { suffix: 'special.acme.net', name: 'Acme Special' },
      { suffix: 'acme.net', name: 'Acme' },
    ],
  },
  txt: {
    spf: {
      prefix: 'v=spf1',
      qualifiers: { '-': 'strict', '~': 'soft', '+': 'open' },
      defaultMode: 'neutral',
    },
    verification: {
      prefixes: [{ prefix: 'acme-verify=', name: 'Acme' }],
      genericPatterns: ['proof-of-owner'],
    },
  },
};

const geo = (query: string, overrides = {}) => ({
  query,
  org: 'Acme Hosting',
  isp: 'Acme ISP',
  asname: 'ACME-AS',
  as: 'AS64500 Acme Hosting',
  city: 'Hanoi',
  countryCode: 'VN',
  ...overrides,
});

describe('buildDnsRecordGroups', () => {
  it('returns no groups for a missing or malformed map', () => {
    expect(buildDnsRecordGroups(undefined, knowledge)).toEqual([]);
    expect(buildDnsRecordGroups(null, knowledge)).toEqual([]);
    expect(buildDnsRecordGroups('A', knowledge)).toEqual([]);
  });

  it('orders groups by the knowledge typeOrder, unknown types alphabetically after', () => {
    const groups = buildDnsRecordGroups(
      { ZZZ: ['z'], TXT: ['t'], CAA: ['c'], A: ['1.1.1.1'], NS: ['ns.example.com'] },
      knowledge,
    );
    expect(groups.map((g) => g.type)).toEqual(['A', 'NS', 'TXT', 'CAA', 'ZZZ']);
  });

  it('drops empty values and groups left without records, and accepts scalar values', () => {
    const groups = buildDnsRecordGroups(
      { A: ['', null, '1.1.1.1'], NS: [], TXT: 'hello' },
      knowledge,
    );
    expect(groups).toEqual([
      { type: 'A', records: [{ value: '1.1.1.1' }] },
      { type: 'TXT', records: [{ value: 'hello' }] },
    ]);
  });

  it('keeps one entry per distinct value within a group', () => {
    const [group] = buildDnsRecordGroups(
      { TXT: ['same', 'other', 'same'] },
      knowledge,
    );
    expect(group.records.map((r) => r.value)).toEqual(['same', 'other']);
  });

  describe('provider annotation', () => {
    it('matches host suffixes case-insensitively, tolerating a trailing dot', () => {
      const [group] = buildDnsRecordGroups({ NS: ['NS1.Acme.NET.'] }, knowledge);
      expect(group.records[0].annotation).toEqual({ kind: 'provider', name: 'Acme' });
    });

    it('takes the first matching rule, so specific suffixes win', () => {
      const [group] = buildDnsRecordGroups({ NS: ['x.special.acme.net'] }, knowledge);
      expect(group.records[0].annotation).toEqual({ kind: 'provider', name: 'Acme Special' });
    });

    it('does not match a mere string suffix of another domain', () => {
      const [group] = buildDnsRecordGroups({ NS: ['notacme.net'] }, knowledge);
      expect(group.records[0].annotation).toBeUndefined();
    });

    it('ignores record types outside hostProviders.types', () => {
      const [group] = buildDnsRecordGroups({ TXT: ['ns1.acme.net'] }, knowledge);
      expect(group.records[0].annotation).toBeUndefined();
    });
  });

  describe('TXT annotation', () => {
    const annotate = (value: string) =>
      buildDnsRecordGroups({ TXT: [value] }, knowledge)[0].records[0].annotation;

    it.each([
      ['v=spf1 include:_spf.acme.net -all', 'strict'],
      ['v=spf1 include:_spf.acme.net ~all', 'soft'],
      ['v=spf1 include:_spf.acme.net ?all', 'neutral'],
      ['v=spf1 include:_spf.acme.net', 'neutral'],
      ['v=spf1 a mx all', 'open'],
      ['v=spf1 a mx +all', 'open'],
      ['v=spf1 include:spf.firewall.example ~all', 'soft'],
      ['v=spf1 include:spf.firewall.example', 'neutral'],
    ])('reads the SPF policy of %s as %s', (value, mode) => {
      expect(annotate(value)).toEqual({ kind: 'spf', mode });
    });

    it('names the issuer of a known verification prefix', () => {
      expect(annotate('acme-verify=abc123')).toEqual({ kind: 'verification', name: 'Acme' });
    });

    it('flags a generic verification pattern without an issuer', () => {
      expect(annotate('my-proof-of-owner-token')).toEqual({ kind: 'verification' });
    });

    it('leaves an unknown TXT value unannotated', () => {
      expect(annotate('just some text')).toBeUndefined();
    });
  });

  describe('geo annotation', () => {
    it('attaches provider, ASN and place for A and AAAA values from the lookup', () => {
      const groups = buildDnsRecordGroups(
        { A: ['1.1.1.1'], AAAA: ['2606:4700::1'] },
        knowledge,
        new Map([
          ['1.1.1.1', geo('1.1.1.1')],
          ['2606:4700::1', geo('2606:4700::1', { org: '', isp: 'Only ISP' })],
        ]),
      );
      expect(groups[0].records[0].annotation).toEqual({
        kind: 'geo',
        name: 'Acme Hosting',
        asn: 'AS64500',
        city: 'Hanoi',
        countryCode: 'VN',
      });
      expect(groups[1].records[0].annotation).toMatchObject({ kind: 'geo', name: 'Only ISP' });
    });

    it('matches the lookup case-insensitively', () => {
      const [group] = buildDnsRecordGroups(
        { AAAA: ['2606:4700::ABCD'] },
        knowledge,
        new Map([['2606:4700::abcd', geo('2606:4700::abcd')]]),
      );
      expect(group.records[0].annotation?.kind).toBe('geo');
    });

    it('leaves the value unannotated when the lookup has no entry', () => {
      const [group] = buildDnsRecordGroups({ A: ['1.1.1.1'] }, knowledge, new Map());
      expect(group.records[0]).toEqual({ value: '1.1.1.1' });
    });

    it('uses geoTypes from the knowledge base, not a fixed list', () => {
      const custom: DnsKnowledge = { ...knowledge, geoTypes: ['A'] };
      const groups = buildDnsRecordGroups(
        { A: ['1.1.1.1'], AAAA: ['2606:4700::1'] },
        custom,
        new Map([
          ['1.1.1.1', geo('1.1.1.1')],
          ['2606:4700::1', geo('2606:4700::1')],
        ]),
      );
      expect(groups[0].records[0].annotation?.kind).toBe('geo');
      expect(groups[1].records[0].annotation).toBeUndefined();
    });
  });
});

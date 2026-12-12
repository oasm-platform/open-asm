import { loadDnsKnowledge, parseDnsKnowledge } from './dns-knowledge';

describe('dns knowledge base', () => {
  it('loads and validates the shipped resources/knowledge/dns-records.json', () => {
    const knowledge = loadDnsKnowledge();
    expect(knowledge.typeOrder).toEqual(expect.arrayContaining(['A', 'AAAA', 'NS', 'MX', 'TXT', 'SOA']));
    expect(knowledge.hostProviders.rules.length).toBeGreaterThan(0);
    expect(knowledge.txt.spf.qualifiers['-']).toBe('strict');
  });

  it('never reads a permissive +all SPF policy as neutral', () => {
    expect(loadDnsKnowledge().txt.spf.qualifiers['+']).toBe('open');
  });

  it('keeps provider suffixes lower-case, so matching can stay case-insensitive', () => {
    for (const { suffix } of loadDnsKnowledge().hostProviders.rules) {
      expect(suffix).toBe(suffix.toLowerCase());
    }
  });

  it('rejects a generic verification pattern that is not a valid regular expression', () => {
    const base = loadDnsKnowledge();
    const broken = {
      ...base,
      txt: { ...base.txt, verification: { ...base.txt.verification, genericPatterns: ['(unclosed'] } },
    };
    expect(() => parseDnsKnowledge(broken)).toThrow(/genericPatterns/);
  });

  it('rejects a document missing required sections', () => {
    expect(() => parseDnsKnowledge({ typeOrder: ['A'] })).toThrow();
  });
});

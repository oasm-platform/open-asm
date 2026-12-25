import { cveIdsOfFinding, CveEnrichmentTarget, normalizeCveIds } from './cve.target';

describe('CVE target', () => {
  it('upper-cases, validates and de-duplicates', () => {
    expect(normalizeCveIds([' cve-2021-44228 ', 'CVE-2021-44228', 'CVE-21-1', '../etc', null])).toEqual([
      'CVE-2021-44228',
    ]);
    expect(new CveEnrichmentTarget().normalize('cve-2024-0001')).toBe('CVE-2024-0001');
    expect(new CveEnrichmentTarget().normalize('CVE-2024-0001/../x')).toBeNull();
  });

  it('prefers the cveId column and otherwise reads name and references', () => {
    expect(cveIdsOfFinding({ cveId: ['cve-2020-0001'], name: 'CVE-1999-0001' })).toEqual(['CVE-2020-0001']);
    expect(
      cveIdsOfFinding({
        cveId: [],
        name: 'Apache Struts - Version Check',
        references: ['https://www.cve.org/CVERecord?id=CVE-2023-50164', 'https://nvd.nist.gov/vuln/detail/cve-2023-50164'],
      }),
    ).toEqual(['CVE-2023-50164']);
  });
});

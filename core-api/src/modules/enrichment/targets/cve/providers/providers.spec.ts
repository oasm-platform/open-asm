import { CveSourceId } from '@/common/enums/enum';
import type { RedisService } from '@/services/redis/redis.service';
import { CirclProvider } from './circl.provider';
import { CisaKevProvider, KEV_FEED_URL, KEV_HASH_KEY } from './cisa-kev.provider';
import { CveOrgProvider } from './cve-org.provider';
import {
  EnrichmentHttpError,
  type EnrichmentHttp as CveHttp,
} from '../../../enrichment.types';
import type { CveSourceContext } from './cve-source.types';
import { describeVersion } from './cve5-record.parser';
import { FirstEpssProvider } from './first-epss.provider';
import { GithubAdvisoryProvider } from './github-advisory.provider';
import { NvdProvider } from './nvd.provider';
import { OsvProvider } from './osv.provider';

const CVE = 'CVE-2021-44228';

/** An http stub answering one JSON body (or status) per URL prefix. */
function httpStub(
  routes: Record<string, { status?: number; body?: unknown }>,
): jest.MockedFunction<CveHttp> {
  return jest.fn((url: string) => {
    const route = Object.entries(routes).find(([prefix]) =>
      url.startsWith(prefix),
    )?.[1];
    return Promise.resolve({
      status: route ? (route.status ?? 200) : 404,
      json: () => Promise.resolve(route?.body),
    });
  });
}

const ctx = (http: CveHttp, apiKey?: string): CveSourceContext => ({
  http,
  credential: apiKey,
});

/** Trimmed from the live CVE.org record of CVE-2021-44228. */
const CVE5_RECORD = {
  dataType: 'CVE_RECORD',
  cveMetadata: {
    state: 'PUBLISHED',
    cveId: CVE,
    datePublished: '2021-12-10T00:00:00.000Z',
    dateUpdated: '2025-10-21T23:25:23.121Z',
  },
  containers: {
    cna: {
      title: 'Apache Log4j2 JNDI features do not protect against attacker controlled LDAP',
      providerMetadata: { shortName: 'apache' },
      descriptions: [
        { lang: 'en', value: 'Apache Log4j2 2.0-beta9 through 2.15.0 JNDI features…' },
      ],
      affected: [
        {
          vendor: 'Apache Software Foundation',
          product: 'Apache Log4j2',
          versions: [
            {
              version: '2.0-beta9',
              status: 'affected',
              lessThan: 'log4j-core*',
              changes: [
                { at: '2.3.1', status: 'unaffected' },
                { at: '2.4', status: 'affected' },
              ],
            },
          ],
        },
      ],
      metrics: [{ other: { type: 'unknown', content: { other: 'critical' } } }],
      problemTypes: [
        { descriptions: [{ cweId: 'CWE-502', description: 'CWE-502 Deserialization' }] },
        { descriptions: [{ description: 'CWE-400 Uncontrolled Resource Consumption' }] },
      ],
      references: [{ url: 'https://logging.apache.org/log4j/2.x/security.html' }],
    },
    adp: [
      {
        providerMetadata: { shortName: 'CISA-ADP' },
        title: 'CISA ADP Vulnrichment',
        metrics: [
          {
            cvssV3_1: {
              version: '3.1',
              baseScore: 10,
              baseSeverity: 'CRITICAL',
              vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H',
            },
          },
          {
            other: {
              type: 'ssvc',
              content: {
                options: [
                  { Exploitation: 'active' },
                  { Automatable: 'yes' },
                  { 'Technical Impact': 'total' },
                ],
              },
            },
          },
          { other: { type: 'kev', content: { dateAdded: '2021-12-10' } } },
        ],
        affected: [{ vendor: 'apache', product: 'log4j', cpes: ['cpe:2.3:a:apache:log4j:*:*:*:*:*:*:*:*'] }],
        references: [{ url: 'https://www.cisa.gov/kev' }],
      },
    ],
  },
};

describe('describeVersion', () => {
  it.each([
    [{ version: '2.0', lessThan: '2.15.0', status: 'affected' }, '>= 2.0, < 2.15.0'],
    [{ version: '0', lessThan: '1.2.3', status: 'affected' }, '< 1.2.3'],
    [{ version: 'n/a', lessThanOrEqual: '4.1', status: 'affected' }, '<= 4.1'],
    [{ version: '5.0.1', status: 'affected' }, '5.0.1'],
    [{ version: '2.0-beta9', lessThan: 'log4j-core*', status: 'affected' }, '2.0-beta9'],
    [{ version: '5.0.1', status: 'unaffected' }, undefined],
  ])('%j → %s', (entry, expected) => {
    expect(describeVersion(entry)).toBe(expected);
  });
});

describe('CveOrgProvider', () => {
  const provider = new CveOrgProvider();

  it('merges the CNA container with CISA Vulnrichment', async () => {
    const http = httpStub({ 'https://cveawg.mitre.org/api/cve/': { body: CVE5_RECORD } });

    const data = await provider.fetch(CVE, ctx(http));

    expect(http).toHaveBeenCalledWith(
      `https://cveawg.mitre.org/api/cve/${CVE}`,
      expect.objectContaining({ Accept: 'application/json' }),
    );
    expect(data).toMatchObject({
      title: expect.stringContaining('Log4j2'),
      description: expect.stringContaining('JNDI'),
      state: 'PUBLISHED',
      publishedAt: '2021-12-10T00:00:00.000Z',
      cwe: ['CWE-502', 'CWE-400'],
      cpe: ['cpe:2.3:a:apache:log4j:*:*:*:*:*:*:*:*'],
      ssvc: { exploitation: 'active', automatable: 'yes', technicalImpact: 'total' },
      kev: { dateAdded: '2021-12-10' },
      affected: [
        {
          vendor: 'Apache Software Foundation',
          product: 'Apache Log4j2',
          versions: ['2.0-beta9'],
          fixedIn: '2.3.1',
        },
      ],
      references: [
        'https://logging.apache.org/log4j/2.x/security.html',
        'https://www.cisa.gov/kev',
      ],
    });
    expect(data?.cvss).toEqual([
      {
        version: '3.1',
        score: 10,
        severity: 'CRITICAL',
        vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H',
        source: CveSourceId.CVE_ORG,
        provider: 'CISA-ADP',
      },
    ]);
  });

  it('answers null on 404 and throws on 5xx', async () => {
    await expect(provider.fetch(CVE, ctx(httpStub({})))).resolves.toBeNull();
    await expect(
      provider.fetch(
        CVE,
        ctx(httpStub({ 'https://cveawg': { status: 503 } })),
      ),
    ).rejects.toBeInstanceOf(EnrichmentHttpError);
  });

  it('uses the rejection reason as the description of a rejected CVE', async () => {
    const http = httpStub({
      'https://cveawg': {
        body: {
          cveMetadata: { cveId: CVE, state: 'REJECTED' },
          containers: {
            cna: { rejectedReasons: [{ lang: 'en', value: 'Duplicate of CVE-2021-1' }] },
          },
        },
      },
    });

    await expect(provider.fetch(CVE, ctx(http))).resolves.toMatchObject({
      state: 'REJECTED',
      description: 'Duplicate of CVE-2021-1',
    });
  });
});

describe('CirclProvider', () => {
  it('reads the same CVE JSON 5 record from vulnerability.circl.lu', async () => {
    const http = httpStub({ 'https://vulnerability.circl.lu/api/vulnerability/': { body: CVE5_RECORD } });

    const data = await new CirclProvider().fetch(CVE, ctx(http));

    expect(data?.cvss?.[0]).toMatchObject({ score: 10, source: CveSourceId.CIRCL });
    expect(new CirclProvider().pageUrl(CVE)).toBe(
      'https://vulnerability.circl.lu/vuln/cve-2021-44228',
    );
  });
});

describe('NvdProvider', () => {
  const provider = new NvdProvider();
  const body = {
    vulnerabilities: [
      {
        cve: {
          id: CVE,
          published: '2021-12-10T10:15:09.143',
          lastModified: '2026-08-11T19:33:44.513',
          vulnStatus: 'Analyzed',
          descriptions: [
            { lang: 'es', value: 'Apache Log4j2 …' },
            { lang: 'en', value: 'Apache Log4j2 2.0-beta9 through 2.15.0' },
          ],
          metrics: {
            cvssMetricV31: [
              {
                source: 'security@apache.org',
                type: 'Secondary',
                cvssData: { version: '3.1', baseScore: 9, vectorString: 'CVSS:3.1/X', baseSeverity: 'CRITICAL' },
              },
              {
                source: 'nvd@nist.gov',
                type: 'Primary',
                cvssData: {
                  version: '3.1',
                  baseScore: 10,
                  vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H',
                  baseSeverity: 'CRITICAL',
                },
              },
            ],
            cvssMetricV2: [
              {
                source: 'nvd@nist.gov',
                type: 'Primary',
                cvssData: { version: '2.0', baseScore: 9.3, vectorString: 'AV:N/AC:M/Au:N/C:C/I:C/A:C' },
                baseSeverity: 'HIGH',
              },
            ],
            ssvcV203: [
              {
                ssvcData: {
                  options: [{ exploitation: 'active' }, { automatable: 'yes' }, { technicalImpact: 'total' }],
                },
              },
            ],
          },
          cisaExploitAdd: '2021-12-10',
          cisaActionDue: '2021-12-24',
          cisaRequiredAction: 'Apply updates',
          cisaVulnerabilityName: 'Apache Log4j2 Remote Code Execution Vulnerability',
          weaknesses: [
            { description: [{ lang: 'en', value: 'CWE-502' }, { lang: 'en', value: 'NVD-CWE-noinfo' }] },
          ],
          configurations: [
            {
              nodes: [
                {
                  cpeMatch: [
                    {
                      vulnerable: true,
                      criteria: 'cpe:2.3:a:apache:log4j:*:*:*:*:*:*:*:*',
                      versionStartIncluding: '2.0.1',
                      versionEndExcluding: '2.3.1',
                    },
                    { vulnerable: false, criteria: 'cpe:2.3:h:vendor:box:-:*:*:*:*:*:*:*' },
                  ],
                  children: [
                    { cpeMatch: [{ vulnerable: true, criteria: 'cpe:2.3:o:vendor:fw:1.0:*:*:*:*:*:*:*' }] },
                  ],
                },
              ],
            },
          ],
          references: [{ url: 'https://example.test/advisory' }],
        },
      },
    ],
  };

  it('sends the API key and reads NVD analysis', async () => {
    const http = httpStub({ 'https://services.nvd.nist.gov/': { body } });

    const data = await provider.fetch(CVE, ctx(http, 'nvd-key'));

    expect(http).toHaveBeenCalledWith(
      `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${CVE}`,
      expect.objectContaining({ apiKey: 'nvd-key' }),
    );
    expect(data).toMatchObject({
      description: 'Apache Log4j2 2.0-beta9 through 2.15.0',
      state: 'PUBLISHED',
      publishedAt: '2021-12-10T10:15:09.143Z',
      cwe: ['CWE-502'],
      cpe: [
        'cpe:2.3:a:apache:log4j:*:*:*:*:*:*:*:* [>= 2.0.1, < 2.3.1]',
        'cpe:2.3:o:vendor:fw:1.0:*:*:*:*:*:*:*',
      ],
      kev: {
        dateAdded: '2021-12-10',
        dueDate: '2021-12-24',
        requiredAction: 'Apply updates',
      },
      ssvc: { exploitation: 'active', automatable: 'yes', technicalImpact: 'total' },
      references: ['https://example.test/advisory'],
    });
    // Primary first within a version, then older versions
    expect(data?.cvss?.map((c) => [c.version, c.score, c.provider, c.severity])).toEqual([
      ['3.1', 10, 'NVD', 'CRITICAL'],
      ['3.1', 9, 'security@apache.org', 'CRITICAL'],
      ['2.0', 9.3, 'NVD', 'HIGH'],
    ]);
  });

  it('sends no key header without a key, and answers null for an empty result', async () => {
    const http = httpStub({ 'https://services.nvd.nist.gov/': { body: { vulnerabilities: [] } } });

    await expect(provider.fetch(CVE, ctx(http))).resolves.toBeNull();
    expect(http.mock.calls[0][1]).not.toHaveProperty('apiKey');
  });

  it('reports a 404 (NVD\'s answer to a bad API key) as an error, not as no record', async () => {
    const http = httpStub({});

    await expect(provider.fetch(CVE, ctx(http, 'bad-key'))).rejects.toThrow(/API key is probably invalid/);
  });

  it('explains a rate limit', async () => {
    const http = httpStub({ 'https://services.nvd.nist.gov/': { status: 429 } });

    await expect(provider.fetch(CVE, ctx(http))).rejects.toThrow(/rate limited or needs an API key/);
  });
});

describe('OsvProvider', () => {
  it('reads packages, fixed versions and aliases; skips GIT ranges', async () => {
    const http = httpStub({
      'https://api.osv.dev/v1/vulns/': {
        body: {
          id: CVE,
          details: 'Apache Log4j2 …',
          aliases: ['GHSA-jfh8-c2jp-5v3q', CVE],
          published: '2021-12-10T10:15:09.143Z',
          severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H' }],
          database_specific: { cwe_ids: ['CWE-502'] },
          affected: [
            {
              package: { ecosystem: 'Maven', name: 'org.apache.logging.log4j:log4j-core' },
              ranges: [
                { type: 'GIT', events: [{ introduced: 'abc' }, { fixed: 'def' }] },
                {
                  type: 'ECOSYSTEM',
                  events: [
                    { introduced: '2.13.0' },
                    { fixed: '2.15.0' },
                    { introduced: '0' },
                    { fixed: '2.3.1' },
                  ],
                },
              ],
            },
            { ranges: [] },
          ],
          references: [{ type: 'WEB', url: 'https://example.test/osv' }],
        },
      },
    });

    const data = await new OsvProvider().fetch(CVE, ctx(http));

    expect(data).toMatchObject({
      description: 'Apache Log4j2 …',
      aliases: ['GHSA-jfh8-c2jp-5v3q'],
      cwe: ['CWE-502'],
      cvss: [
        {
          version: '3.1',
          vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H',
          source: CveSourceId.OSV,
        },
      ],
      affected: [
        {
          ecosystem: 'Maven',
          product: 'org.apache.logging.log4j:log4j-core',
          versions: ['>= 2.13.0, < 2.15.0', '< 2.3.1'],
          fixedIn: '2.15.0',
        },
      ],
    });
  });
});

describe('GithubAdvisoryProvider', () => {
  const advisory = {
    ghsa_id: 'GHSA-jfh8-c2jp-5v3q',
    html_url: 'https://github.com/advisories/GHSA-jfh8-c2jp-5v3q',
    summary: 'Remote code injection in Log4j',
    description: 'Log4j versions prior to 2.16.0 …',
    published_at: '2021-12-10T00:40:56Z',
    updated_at: '2025-01-01T00:00:00Z',
    cvss: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', score: 10 },
    cvss_severities: {
      cvss_v3: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', score: 10 },
      cvss_v4: { vector_string: null, score: 0 },
    },
    cwes: [{ cwe_id: 'CWE-502' }, { cwe_id: 'CWE-917' }],
    vulnerabilities: [
      {
        package: { ecosystem: 'maven', name: 'org.apache.logging.log4j:log4j-core' },
        vulnerable_version_range: '>= 2.13.0, < 2.15.0',
        first_patched_version: '2.15.0',
      },
    ],
    references: ['https://nvd.nist.gov/vuln/detail/CVE-2021-44228'],
  };

  it('sends the token and reads the advisory', async () => {
    const http = httpStub({ 'https://api.github.com/advisories': { body: [advisory] } });

    const data = await new GithubAdvisoryProvider().fetch(CVE, ctx(http, 'ghp_x'));

    expect(http.mock.calls[0][1]).toMatchObject({ Authorization: 'Bearer ghp_x' });
    expect(data).toMatchObject({
      title: 'Remote code injection in Log4j',
      aliases: ['GHSA-jfh8-c2jp-5v3q'],
      cwe: ['CWE-502', 'CWE-917'],
      affected: [
        {
          ecosystem: 'maven',
          product: 'org.apache.logging.log4j:log4j-core',
          versions: ['>= 2.13.0, < 2.15.0'],
          fixedIn: '2.15.0',
        },
      ],
      references: [
        'https://github.com/advisories/GHSA-jfh8-c2jp-5v3q',
        'https://nvd.nist.gov/vuln/detail/CVE-2021-44228',
      ],
    });
    // The legacy `cvss` repeats cvss_v3, and an empty v4 is dropped
    expect(data?.cvss).toHaveLength(1);
  });

  it('answers null when GitHub has no advisory for the CVE', async () => {
    const http = httpStub({ 'https://api.github.com/advisories': { body: [] } });

    await expect(new GithubAdvisoryProvider().fetch(CVE, ctx(http))).resolves.toBeNull();
  });
});

describe('FirstEpssProvider', () => {
  it('reads score, percentile and date', async () => {
    const http = httpStub({
      'https://api.first.org/data/v1/epss': {
        body: { data: [{ cve: CVE, epss: '0.999990000', percentile: '1.000000000', date: '2026-12-19' }] },
      },
    });

    await expect(new FirstEpssProvider().fetch(CVE, ctx(http))).resolves.toEqual({
      epss: { score: 0.99999, percentile: 1, date: '2026-12-19' },
    });
  });

  it('answers null for an unscored CVE', async () => {
    const http = httpStub({ 'https://api.first.org/': { body: { data: [] } } });

    await expect(new FirstEpssProvider().fetch(CVE, ctx(http))).resolves.toBeNull();
  });
});

describe('CisaKevProvider', () => {
  const entry = {
    cveID: CVE,
    vulnerabilityName: 'Apache Log4j2 Remote Code Execution Vulnerability',
    dateAdded: '2021-12-10',
    dueDate: '2021-12-24',
    requiredAction: 'Apply updates',
    knownRansomwareCampaignUse: 'Known',
    notes: 'https://nvd.nist.gov/vuln/detail/CVE-2021-44228',
    cwes: ['CWE-502'],
  };

  interface MultiStub {
    hset: jest.Mock<MultiStub, [string, Record<string, string>]>;
    rename: jest.Mock<MultiStub, [string, string]>;
    set: jest.Mock<MultiStub, unknown[]>;
    exec: jest.Mock<Promise<unknown[]>, []>;
  }

  function redisStub(loaded: boolean) {
    const hash = new Map<string, string>();
    const multi = {} as MultiStub;
    multi.hset = jest.fn((_key: string, values: Record<string, string>) => {
      Object.entries(values).forEach(([k, v]) => hash.set(k, v));
      return multi;
    });
    multi.rename = jest.fn(() => multi);
    multi.set = jest.fn(() => multi);
    multi.exec = jest.fn(() => Promise.resolve([]));
    const redis = {
      get: jest.fn(() => Promise.resolve(loaded ? 'yes' : null)),
      cacheClient: {
        hget: jest.fn((_key: string, field: string) => Promise.resolve(hash.get(field) ?? null)),
        multi: jest.fn(() => multi),
      },
    };
    return { redis, multi, hash };
  }

  it('downloads the catalog once, swaps it in and answers from it', async () => {
    const { redis, multi } = redisStub(false);
    const http = httpStub({ [KEV_FEED_URL]: { body: { vulnerabilities: [entry] } } });
    const provider = new CisaKevProvider(redis as unknown as RedisService);

    const data = await provider.fetch(CVE, ctx(http));

    expect(http).toHaveBeenCalledTimes(1);
    expect(multi.rename).toHaveBeenCalledWith(expect.stringMatching(/:tmp:/), KEV_HASH_KEY);
    expect(multi.set).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'EX', 43200);
    expect(data).toEqual({
      title: 'Apache Log4j2 Remote Code Execution Vulnerability',
      kev: {
        dateAdded: '2021-12-10',
        dueDate: '2021-12-24',
        requiredAction: 'Apply updates',
        knownRansomwareCampaignUse: 'Known',
        vulnerabilityName: 'Apache Log4j2 Remote Code Execution Vulnerability',
        notes: 'https://nvd.nist.gov/vuln/detail/CVE-2021-44228',
      },
      cwe: ['CWE-502'],
    });
  });

  it('skips the download while the catalog is fresh; a missing CVE is null', async () => {
    const { redis } = redisStub(true);
    const http = httpStub({});
    const provider = new CisaKevProvider(redis as unknown as RedisService);

    await expect(provider.fetch('CVE-2020-0001', ctx(http))).resolves.toBeNull();
    expect(http).not.toHaveBeenCalled();
  });

  it('refuses an empty catalog instead of storing it', async () => {
    const { redis, multi } = redisStub(false);
    const http = httpStub({ [KEV_FEED_URL]: { body: { vulnerabilities: [] } } });

    await expect(
      new CisaKevProvider(redis as unknown as RedisService).fetch(CVE, ctx(http)),
    ).rejects.toThrow(/empty/);
    expect(multi.exec).not.toHaveBeenCalled();
  });
});

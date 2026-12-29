import { Severity, VulnerabilityEventType } from '@/common/enums/enum';
import {
  type AssetHistoryInput,
  buildAssetHistory,
  type FindingRow,
  type HttpProbeRow,
  isInfoFinding,
  isPastCursor,
  neededFor,
  parseIssueStatusComment,
  type PortScanRow,
  withGoneReasons,
} from './asset-history';
import { AssetHistoryKind as Kind } from './dto/asset-history.dto';

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

const scan = (n: number, ports: number[], extra: Partial<PortScanRow> = {}): PortScanRow => ({
  id: `scan-${n}`,
  at: day(n),
  runId: `run-${n}`,
  ports,
  scope: 'workflow',
  jobsKey: 'naabu',
  incomplete: false,
  ...extra,
});

const probe = (n: number, extra: Partial<HttpProbeRow> = {}): HttpProbeRow => ({
  id: `probe-${n}`,
  at: day(n),
  runId: `run-${n}`,
  serviceId: 'https',
  port: 443,
  failed: false,
  statusCode: 200,
  title: 'Shop',
  webserver: 'nginx',
  technologies: [{ name: 'Nginx', version: '1.24' }],
  ips: ['192.0.2.1'],
  certificate: { fingerprint: 'aa', issuer: "Let's Encrypt", commonName: 'shop', notAfter: day(90) },
  ...extra,
});

const finding = (extra: Partial<FindingRow> = {}): FindingRow => ({
  id: 'cve',
  name: 'Log4Shell',
  severity: Severity.CRITICAL,
  cveIds: ['CVE-2021-44228'],
  ports: ['443'],
  foundAt: day(2),
  fixedAt: null,
  ...extra,
});

const complete = (input: Partial<AssetHistoryInput>): AssetHistoryInput => ({
  asset: { id: 'host', createdAt: day(1) },
  services: [],
  portScans: [],
  portScansSince: null,
  probes: [],
  probesSince: null,
  findings: [],
  findingEvents: [],
  issues: [],
  issueComments: [],
  ...input,
});

const build = (input: Partial<AssetHistoryInput>) => {
  const history = buildAssetHistory(complete(input));
  return withGoneReasons(history, history, complete(input));
};

/** `kind ports` oldest first, without the discovery of the host. */
const summary = (input: Partial<AssetHistoryInput>) =>
  build(input)
    .reverse()
    .filter((e) => e.kind !== Kind.HOST_DISCOVERED)
    .map((e) => `${e.kind} ${e.ports.join(',')}`.trim());

describe('asset history: ports', () => {
  it('reports ports that open, close and open again', () => {
    expect(
      summary({ portScans: [scan(1, [80, 443]), scan(2, [80, 443, 8443]), scan(3, [80, 443]), scan(4, [80, 443, 8443])] }),
    ).toEqual(['port_opened 80,443', 'port_opened 8443', 'port_closed 8443', 'port_opened 8443']);
  });

  it('closes nothing when a scan finds no port at all', () => {
    expect(summary({ portScans: [scan(1, [80, 443]), scan(2, []), scan(3, []), scan(4, [80])] })).toEqual([
      'port_opened 80,443',
      'no_open_ports 80,443',
      'ports_back 80',
      'port_closed 443',
    ]);
  });

  it.each([
    ['another workflow', { scope: 'other' }],
    ['another config', { jobsKey: 'top-100' }],
    ['an unknown scope', { scope: null }],
  ])('closes nothing after a scan of %s', (_name, extra) => {
    expect(summary({ portScans: [scan(1, [80, 8443]), scan(2, [80], extra)] })).toEqual(['port_opened 80,8443']);
  });

  it('compares by workflow once the jobs of a scan are pruned', () => {
    expect(summary({ portScans: [scan(1, [80, 8443], { jobsKey: null }), scan(2, [80])] })).toContain('port_closed 8443');
  });

  it('takes the port scans of one run together', () => {
    const second = scan(1, [8443], { id: 'scan-1b' });
    const later = scan(2, [8443], { id: 'scan-2b' });
    expect(summary({ portScans: [scan(1, [80]), second, scan(2, [80]), later] })).toEqual(['port_opened 80,8443']);
    // One of the two scans of the second run did not finish.
    expect(summary({ portScans: [scan(1, [80]), second, scan(2, [80])] })).toEqual(['port_opened 80,8443']);
  });

  it('compares with the last complete scan after an incomplete one', () => {
    const partial = scan(2, [80], { jobsKey: 'naabu-failed' });
    expect(summary({ portScans: [scan(1, [80, 443]), partial, scan(3, [80])] })).toEqual([
      'port_opened 80,443',
      'port_closed 443',
    ]);
  });

  it('neither compares a cancelled run nor compares with it', () => {
    const cancelled = scan(2, [80], { jobsKey: null, incomplete: true });
    const portScans = [scan(1, [80, 443]), cancelled];
    expect(summary({ portScans })).toEqual(['port_opened 80,443']);
    expect(summary({ portScans: [...portScans, scan(3, [80])] })).toEqual(['port_opened 80,443', 'port_closed 443']);
  });

  it('dates ports that are older than the loaded scans by their service', () => {
    const events = build({
      portScans: [scan(10, [80, 443]), scan(11, [80, 443, 8443])],
      portScansSince: day(10),
      services: [
        { id: 'http', port: 80, createdAt: day(2) },
        { id: 'https', port: 443, createdAt: day(3) },
        { id: 'alt', port: 8443, createdAt: day(11) },
      ],
    });
    expect(events.filter((e) => e.kind === Kind.PORT_OPENED).map((e) => [e.at, e.ports])).toEqual([
      [day(11), [8443]],
      [day(3), [443]],
      [day(2), [80]],
    ]);
  });

  const openings = (input: Partial<AssetHistoryInput>) =>
    build(input)
      .reverse()
      .filter((e) => e.kind === Kind.PORT_OPENED)
      .map((e) => [e.id, e.at, e.ports]);

  it('gives the first opening of a port the same id and date after its first scan is no longer loaded', () => {
    const services = [
      { id: 'b-https', port: 443, createdAt: day(2) },
      { id: 'a-http', port: 80, createdAt: day(2) },
    ];
    const portScans = [scan(2, [80, 443]), scan(3, [80, 443])];
    const all = openings({ services, portScans });
    expect(all).toEqual([['port_opened:a-http', day(2), [80, 443]]]);
    expect(openings({ services, portScans: portScans.slice(1), portScansSince: day(3) })).toEqual(all);
  });

  it('dates a re-created service by the first scan row that reports its port', () => {
    const services = [
      { id: 'http', port: 80, createdAt: day(5) },
      { id: 'alt', port: 8443, createdAt: day(5) },
    ];
    // Two rows of one run: each port has the date of its own row.
    const portScans = [scan(1, [80]), scan(2, [8443], { id: 'scan-2', runId: 'run-1' })];
    expect(openings({ services, portScans })).toEqual([
      ['port_opened:http', day(1), [80]],
      ['port_opened:alt', day(2), [8443]],
    ]);
  });

  it('dates only the reopening of a port with a service by its scan', () => {
    const services = [{ id: 'alt', port: 8443, createdAt: day(1) }];
    const portScans = [scan(1, [80, 8443]), scan(2, [80]), scan(3, [80, 8443])];
    expect(openings({ services, portScans }).filter(([, , ports]) => String(ports) === '8443')).toEqual([
      ['port_opened:alt', day(1), [8443]],
      ['port_opened:scan-3', day(3), [8443]],
    ]);
  });

  it('keeps a port open that answered a probe of the same run', () => {
    const events = summary({ portScans: [scan(1, [80, 443]), scan(2, [80])], probes: [probe(2)] });
    expect(events).not.toContain('port_closed 443');
  });

  it('reports services no port scan has seen', () => {
    expect(summary({ services: [{ id: 's', port: 8080, createdAt: day(3) }] })).toEqual(['port_opened 8080']);
  });
});

describe('asset history: websites, certificates and IP addresses', () => {
  const changes = (probes: HttpProbeRow[], kind: Kind) =>
    build({ probes })
      .reverse()
      .filter((e) => e.kind === kind)
      .flatMap((e) => e.changes.map((c) => `${c.field}: ${c.from} > ${c.to}`));

  it('is silent while nothing changes', () => {
    expect(summary({ probes: [probe(1), probe(2), probe(3)] }).sort()).toEqual([
      'certificate_changed 443',
      'ip_changed',
      'website_found 443',
    ]);
  });

  it('reports what changed on the website', () => {
    const next = probe(2, {
      statusCode: 403,
      title: 'Login',
      technologies: [{ name: 'Nginx', version: '1.26' }, { name: 'PHP', version: null }],
    });
    expect(changes([probe(1), next], Kind.WEBSITE_CHANGED)).toEqual([
      'status_code: 200 > 403',
      'title: Shop > Login',
      'technology: Nginx 1.24 > Nginx 1.26',
      'technology: null > PHP',
    ]);
  });

  it('names the technology of a change without its version', () => {
    const next = probe(2, { technologies: [{ name: 'Nginx', version: '1.26' }] });
    const changed = build({ probes: [probe(1), next] }).find((e) => e.kind === Kind.WEBSITE_CHANGED);
    expect(changed?.changes).toEqual([
      { field: 'technology', from: 'Nginx 1.24', to: 'Nginx 1.26', technology: { name: 'Nginx' } },
    ]);
  });

  it('does not take an error page or a missing version for a removed technology', () => {
    const error = probe(2, { statusCode: 502, title: 'Shop', technologies: [] });
    const unversioned = probe(3, { technologies: [{ name: 'Nginx', version: null }] });
    expect(changes([probe(1), error, unversioned], Kind.WEBSITE_CHANGED)).toEqual([
      'status_code: 200 > 502',
      'status_code: 502 > 200',
    ]);
  });

  it('reports a website that goes down once, and its return', () => {
    const failed = (n: number) => probe(n, { failed: true, statusCode: null, title: null, technologies: [], ips: [], certificate: null });
    expect(summary({ probes: [probe(1), failed(2), failed(3), probe(4)] }).filter((e) => e.startsWith('website'))).toEqual([
      'website_found 443',
      'website_down 443',
      'website_up 443',
    ]);
  });

  it('reports a new certificate', () => {
    const renewed = probe(2, {
      certificate: { fingerprint: 'bb', issuer: "Let's Encrypt", commonName: 'shop', notAfter: day(180) },
    });
    expect(changes([probe(1), renewed], Kind.CERTIFICATE_CHANGED).slice(-4)).toContain('fingerprint: aa > bb');
    expect(build({ probes: [probe(1), renewed] }).filter((e) => e.kind === Kind.CERTIFICATE_CHANGED)).toHaveLength(2);
  });

  it('reports a new IP address, but not a rotation between known ones', () => {
    const at = (n: number, ip: string) => probe(n, { ips: [ip] });
    const probes = [at(1, '192.0.2.1'), at(2, '192.0.2.2'), at(3, '192.0.2.1'), at(4, '192.0.2.2')];
    expect(changes(probes, Kind.IP_CHANGED).sort()).toEqual(['ip: 192.0.2.1 > 192.0.2.2', 'ip: null > 192.0.2.1']);
  });

  it('dates a new IP address from the probe that shows it, not from the start of its run', () => {
    const run = [probe(9, { runId: 'long' }), probe(11, { runId: 'long', id: 'late', ips: ['192.0.2.9'] })];
    const events = build({ probes: [probe(2), ...run], probesSince: day(10) }).filter((e) => e.kind === Kind.IP_CHANGED);
    expect(events.map((e) => [e.at, e.changes[0].from, e.changes[0].to])).toEqual([
      [day(11), '192.0.2.1', '192.0.2.1, 192.0.2.9'],
    ]);
  });

  const ipChanges = (input: Partial<AssetHistoryInput>) =>
    build(input)
      .reverse()
      .filter((e) => e.kind === Kind.IP_CHANGED)
      .map((e) => [e.id, e.changes[0].from, e.changes[0].to]);
  /** A probe of the run `long`, `n` days in. */
  const long = (n: number, ips: string[]) => probe(n, { runId: 'long', ips });

  it('reports each new address of a run at the probe that shows it', () => {
    expect(ipChanges({ probes: [probe(1, { ips: ['A'] }), long(2, ['C']), long(3, ['B'])] })).toEqual([
      ['ip_changed:probe-1', null, 'A'],
      ['ip_changed:probe-2', 'A', 'C'],
      ['ip_changed:probe-3', 'C', 'B, C'],
    ]);
    // A known address the run shows first is no change of its own.
    expect(ipChanges({ probes: [probe(1, { ips: ['A'] }), long(2, ['A']), long(3, ['B'])] })).toEqual([
      ['ip_changed:probe-1', null, 'A'],
      ['ip_changed:probe-3', 'A', 'A, B'],
    ]);
  });

  it('reports the addresses of the first run one probe at a time, unless older probes are gone', () => {
    const probes = [long(2, ['A']), long(3, ['B']), long(4, ['A'])];
    expect(ipChanges({ probes })).toEqual([
      ['ip_changed:probe-2', null, 'A'],
      ['ip_changed:probe-3', 'A', 'A, B'],
    ]);
    expect(ipChanges({ probes, probesSince: day(2) })).toEqual([]);
  });

  it('reports an address a run adds after the retention cutoff, not the one it added before', () => {
    const probes = [probe(2, { ips: ['A'] }), long(9, ['B']), long(11, ['C'])];
    expect(ipChanges({ probes, probesSince: day(10) })).toEqual([['ip_changed:probe-11', 'B', 'B, C']]);
  });

  it('dates an address two overlapping runs see from the first of their probes', () => {
    const probes = [
      probe(1, { ips: ['A'] }),
      long(2, ['A']),
      probe(3, { ips: ['B'] }),
      long(4, ['B']),
      long(5, ['C']),
    ];
    expect(ipChanges({ probes })).toEqual([
      ['ip_changed:probe-1', null, 'A'],
      ['ip_changed:probe-3', 'A', 'B'],
      ['ip_changed:probe-5', 'A, B', 'A, B, C'],
    ]);
  });

  it('does not call the oldest kept probe the first one', () => {
    const services = [{ id: 'https', port: 443, createdAt: day(1) }];
    expect(summary({ services, probes: [probe(20)], probesSince: day(10) })).toEqual(['port_opened 443']);
  });

  it('reports nothing from before the retention, but still compares with it', () => {
    // The newest probe of each service is kept, however old it is.
    const http = probe(3, { id: 'http-3', serviceId: 'http', port: 80, ips: ['192.0.2.9'] });
    const old = [probe(2), http];
    expect(summary({ probes: old, probesSince: day(10) })).toEqual([]);
    expect(summary({ probes: [...old, probe(20, { title: 'New shop' })], probesSince: day(10) })).toEqual(['website_changed 443']);
  });
});

describe('asset history: vulnerabilities', () => {
  const status = (n: number, toStatus: string) => ({
    id: `event-${n}`,
    vulnerabilityId: 'cve',
    type: VulnerabilityEventType.STATUS_CHANGED,
    toStatus,
    at: day(n),
  });
  const detected = { ...status(2, 'new'), type: VulnerabilityEventType.DETECTED };

  it('reports when it was found, gone and found again', () => {
    const events = build({
      findings: [finding({ fixedAt: day(5) })],
      findingEvents: [detected, status(3, 'active'), status(5, 'fixed'), status(8, 'resurfaced'), status(9, 'fixed')],
    }).filter((e) => e.vulnerability);
    expect(events.reverse().map((e) => e.kind)).toEqual([
      'vulnerability_found',
      'vulnerability_gone',
      'vulnerability_resurfaced',
      'vulnerability_gone',
    ]);
    expect(events[0].vulnerability?.cveIds).toEqual(['CVE-2021-44228']);
  });

  const merged = (n: number) => ({ ...status(n, ''), id: `merged-${n}`, type: VulnerabilityEventType.MERGED, toStatus: null });
  const timeline = (foundAt: Date, findingEvents: AssetHistoryInput['findingEvents']) =>
    build({ findings: [finding({ foundAt })], findingEvents })
      .filter((e) => e.vulnerability)
      .reverse()
      .map((e) => [e.kind, e.at.getUTCDate()]);

  it('starts a confirmed potential finding at its confirmation', () => {
    // Merging a proposal into it restarts the date it was found and opens it again.
    const potential = [detected, { ...status(3, ''), type: VulnerabilityEventType.DISMISSED }, status(4, 'fixed')];
    const confirmation = [status(6, 'resurfaced'), merged(6)];
    expect(timeline(day(6), [...potential, ...confirmation, status(9, 'fixed'), merged(10)])).toEqual([
      ['vulnerability_found', 6],
      ['vulnerability_gone', 9],
    ]);
  });

  it('keeps the past of a finding that was already confirmed when a proposal is merged into it', () => {
    expect(timeline(day(2), [detected, status(4, 'fixed'), status(5, 'resurfaced'), merged(6)])).toEqual([
      ['vulnerability_found', 2],
      ['vulnerability_gone', 4],
      ['vulnerability_resurfaced', 5],
    ]);
  });

  const gone = (input: Partial<AssetHistoryInput>) =>
    build({ findings: [finding()], findingEvents: [detected, status(5, 'fixed')], ...input }).find(
      (e) => e.kind === Kind.VULNERABILITY_GONE,
    )?.goneReason;

  it('says whether the host answered when it was no longer found', () => {
    expect(gone({ probes: [probe(4)] })).toBe('host_answered');
    expect(gone({ probes: [probe(4, { failed: true })] })).toBe('no_answer');
    expect(gone({ portScans: [scan(3, [80]), scan(4, [])] })).toBe('no_answer');
    // The website of the finding is down, another one is not.
    expect(gone({ probes: [probe(4, { failed: true }), probe(4, { id: 'x', serviceId: 'http', port: 80 })] })).toBe('no_answer');
    expect(gone({})).toBe('unknown');
  });

  it('does not call a finding patched when its port was closed', () => {
    const portScans = [scan(3, [80, 443]), scan(4, [80])];
    expect(gone({ portScans })).toBe('port_closed');
    // Open again before the finding was gone.
    expect(gone({ portScans: [...portScans, scan(5, [80, 443])] })).toBe('host_answered');
    // A web scan already got an answer on the port, no port scan ran since.
    const back = probe(4, { at: new Date(day(4).getTime() + 3_600_000), runId: 'web' });
    expect(gone({ portScans, probes: [back] })).toBe('host_answered');
    expect(gone({ portScans, probes: [{ ...back, failed: true }] })).toBe('port_closed');
  });

  it('ignores an answer that is too old or came later', () => {
    const old = new Date(day(5).getTime() - 8 * 86_400_000);
    expect(gone({ probes: [probe(1, { at: old }), probe(6)] })).toBe('unknown');
  });

  it('marks informational findings without a CVE', () => {
    const events = build({
      findings: [finding({ severity: Severity.INFO }), finding({ id: 'tech', severity: Severity.INFO, cveIds: null })],
    });
    expect(events.filter(isInfoFinding).map((e) => e.vulnerability?.id)).toEqual(['tech']);
  });
});

describe('asset history: issues', () => {
  const issue = { id: 'issue', no: 7, title: 'Patch', createdAt: day(3), linkedAt: day(3) };

  it('reports its creation and status changes', () => {
    const comment = (n: number, content: string) => ({ id: `c-${n}`, issueId: 'issue', content, at: day(n) });
    const events = build({
      issues: [issue],
      issueComments: [
        comment(4, 'Status changed from open to in_progress: on it'),
        comment(5, 'Resolved automatically: all 1 linked finding(s) are fixed or dismissed (verified).'),
        comment(6, 'Something else'),
      ],
    }).filter((e) => e.issue);
    expect(events.reverse().map((e) => [e.kind, e.changes[0]?.to])).toEqual([
      ['issue_created', undefined],
      ['issue_status_changed', 'in_progress'],
      ['issue_status_changed', 'resolved'],
    ]);
  });

  it('starts at the link when an older issue is linked to the host', () => {
    expect(summary({ issues: [{ ...issue, linkedAt: day(9) }] })).toEqual(['issue_linked']);
  });

  it('reads the texts the issues module writes', () => {
    expect(parseIssueStatusComment('Status changed from open to closed (wont_fix)')).toEqual({ from: 'open', to: 'closed' });
    expect(parseIssueStatusComment('Reopened: finding resurfaced (seen by Nuclei).')).toEqual({ from: null, to: 'open' });
    expect(parseIssueStatusComment('Priority raised')).toBeNull();
  });
});

describe('asset history: paging', () => {
  const hour = (n: number, h: number) => new Date(day(n).getTime() + h * 3_600_000);
  const input = complete({
    services: [
      { id: 'https', port: 443, createdAt: day(2) },
      // Imported on day 3, first scanned on day 6.
      { id: 'alt', port: 8443, createdAt: day(3) },
      { id: 'old', port: 22, createdAt: day(1) },
      // Created again after its port was first scanned.
      { id: 'http', port: 80, createdAt: day(7) },
    ],
    portScansSince: hour(1, 12),
    portScans: [scan(2, [80, 443]), scan(4, [80]), scan(5, [80, 443]), scan(6, [80, 8443]), scan(8, [80])],
    probes: [
      probe(2),
      // The run of day 4 reaches the website hours after its port scan did not see the port.
      probe(4, { at: hour(4, 6), title: 'Late', ips: ['192.0.2.7'] }),
      // Another run overlaps with it and shows a new address before it does.
      probe(4, { id: 'overlap', runId: 'run-overlap', at: hour(4, 7), ips: ['192.0.2.6'] }),
      probe(4, { id: 'probe-4b', at: hour(4, 8), ips: ['192.0.2.5', '192.0.2.6'] }),
      probe(5, { failed: true }),
      probe(6, { certificate: null, ips: ['192.0.2.8'] }),
    ],
    findings: [finding({ fixedAt: hour(6, 1) }), finding({ id: 'other', ports: ['8443'], foundAt: day(6), fixedAt: day(9) })],
  });
  const all = withGoneReasons(buildAssetHistory(input), buildAssetHistory(input), input);

  it('derives the same events from only the rows a page needs', () => {
    expect(all.length).toBeGreaterThan(10);
    all.forEach((cursor, index) => {
      const needed = neededFor(cursor, input.portScans, input.probes);
      const part = {
        ...input,
        portScans: input.portScans.filter(needed),
        probes: input.probes.filter(needed),
      };
      const history = buildAssetHistory(part);
      const rest = history.filter((e) => isPastCursor(e, cursor));
      expect(withGoneReasons(rest, history, part)).toEqual(all.slice(index + 1));
    });
  });

  it('leaves out newer rows, but keeps the run the cursor falls in', () => {
    const needed = neededFor({ at: day(4), id: 'port_opened:x' }, input.portScans, input.probes);
    expect(input.portScans.filter(needed).map((row) => row.runId)).toEqual(['run-2', 'run-4']);
    expect(input.probes.filter(needed).map((row) => row.runId)).toEqual(['run-2', 'run-4', 'run-4']);
  });
});

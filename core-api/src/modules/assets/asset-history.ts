import {
  IssueStatus,
  Severity,
  VulnerabilityDetectionStatus,
  VulnerabilityEventType,
} from '@/common/enums/enum';
import {
  AssetHistoryCategory as Category,
  type AssetHistoryChangeDto,
  type AssetHistoryEventDto,
  AssetHistoryField as Field,
  AssetHistoryGoneReason as GoneReason,
  AssetHistoryKind as Kind,
} from './dto/asset-history.dto';
import type { AssetHistoryCursor } from './asset-history-cursor';

/**
 * Turns what the scans of one host stored into its timeline. Pure: the rows
 * come from AssetHistoryService. Scans only store what they saw, so what
 * disappeared is derived here by comparing scans, and only between scans that
 * could have seen the same thing.
 */

/** One `ports` row: what one port scan job found. */
export interface PortScanRow {
  id: string;
  at: Date;
  runId: string | null;
  ports: number[];
  /** What was run, e.g. the workflow; null when unknown. */
  scope: string | null;
  /** Tools and config of the run's port scan jobs; null once the jobs are pruned. */
  jobsKey: string | null;
  /** Its jobs still run, were cancelled or did not complete: it may have missed ports. */
  incomplete: boolean;
}

/** One `http_responses` row with its facets. */
export interface HttpProbeRow {
  id: string;
  at: Date;
  runId: string | null;
  serviceId: string;
  port: number;
  failed: boolean;
  statusCode: number | null;
  title: string | null;
  webserver: string | null;
  technologies: Array<{ name: string; version: string | null }>;
  ips: string[];
  certificate: {
    fingerprint: string | null;
    issuer: string | null;
    commonName: string | null;
    notAfter: Date | null;
  } | null;
}

export interface FindingRow {
  id: string;
  name: string;
  severity: Severity;
  cveIds: string[] | null;
  ports: string[] | null;
  foundAt: Date;
  fixedAt: Date | null;
}

export interface FindingEventRow {
  id: string;
  vulnerabilityId: string;
  type: VulnerabilityEventType;
  toStatus: string | null;
  at: Date;
}

export interface IssueRow {
  id: string;
  no: number;
  title: string;
  createdAt: Date;
  /** When the issue was first linked to the host or one of its findings. */
  linkedAt: Date;
}

export interface IssueCommentRow {
  id: string;
  issueId: string;
  content: string;
  at: Date;
}

export interface AssetHistoryInput {
  asset: { id: string; createdAt: Date };
  services: Array<{ id: string; port: number; createdAt: Date }>;
  portScans: PortScanRow[];
  /** Port scans before this are over the limit and not loaded; null when all are. */
  portScansSince: Date | null;
  probes: HttpProbeRow[];
  /** Probes before this are not loaded (deleted or over the limit); null when all are. */
  probesSince: Date | null;
  findings: FindingRow[];
  findingEvents: FindingEventRow[];
  issues: IssueRow[];
  issueComments: IssueCommentRow[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Runs an address must be absent from before it counts as new again: a
 *  load balancer that rotates its addresses is not a change every scan. */
const IP_MEMORY_RUNS = 10;
/** How old an observation may be to say whether the host answered. */
const ANSWER_WINDOW = 7 * DAY;

const byTime = <T extends { at: Date; id: string }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : 1));

const sortedPorts = (ports: Iterable<number>): number[] => [...ports].sort((a, b) => a - b);

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

const event = (
  kind: Kind,
  category: Category,
  key: string,
  at: Date,
  rest: Partial<AssetHistoryEventDto> = {},
): AssetHistoryEventDto => ({
  id: `${kind}:${key}`,
  kind,
  category,
  at,
  ports: [],
  changes: [],
  vulnerability: null,
  issue: null,
  goneReason: null,
  ...rest,
});

/** The port scans of one run count as one: together they are what the run saw. */
interface PortScan {
  id: string;
  at: Date;
  runId: string | null;
  ports: Set<number>;
  rows: number;
  scope: string | null;
  jobsKey: string | null;
  incomplete: boolean;
}

function mergeRunScans(rows: PortScanRow[]): PortScan[] {
  return [...groupBy(byTime(rows), (row) => row.runId ?? row.id).values()].map((group) => ({
    id: group[0].id,
    at: group[group.length - 1].at,
    runId: group[0].runId,
    ports: new Set(group.flatMap((row) => row.ports)),
    rows: group.length,
    scope: group[0].scope,
    jobsKey: group[0].jobsKey,
    incomplete: group.some((row) => row.incomplete),
  }));
}

/** Whether `next` looked at everything `prev` looked at. */
const covers = (prev: PortScan, next: PortScan): boolean =>
  prev.rows === next.rows &&
  (prev.jobsKey === null || next.jobsKey === null || prev.jobsKey === next.jobsKey);

/**
 * The first opening of each port that has a service. The service dates it, so its
 * id and date stay the same once the scan that found it is no longer loaded.
 */
function firstOpenings(
  rows: PortScanRow[],
  services: AssetHistoryInput['services'],
): AssetHistoryEventDto[] {
  const reported = new Map<number, Date>();
  for (const row of byTime(rows)) {
    for (const port of row.ports) if (!reported.has(port)) reported.set(port, row.at);
  }
  const openings = services.map(({ id, port, createdAt }) => {
    const first = reported.get(port);
    // A service that was created again is younger than the first report of its port.
    return { id, port, at: first && first < createdAt ? first : createdAt };
  });
  // What one scan found is one event.
  return [...groupBy(byTime(openings), ({ at }) => at.toISOString()).values()].map((group) =>
    event(Kind.PORT_OPENED, Category.PORT, group[0].id, group[0].at, {
      ports: sortedPorts(group.map(({ port }) => port)),
    }),
  );
}

/**
 * A port is closed only when a scan of the same scope that reported it before
 * no longer does while it does find other ports. A scan that finds nothing at
 * all more likely did not reach the host, so it closes nothing.
 */
export function portEvents(
  rows: PortScanRow[],
  services: AssetHistoryInput['services'],
  probes: HttpProbeRow[],
  since: Date | null,
): AssetHistoryEventDto[] {
  const events = firstOpenings(rows, services);
  const answered = new Set(probes.filter((p) => !p.failed).map((p) => `${p.runId}:${p.port}`));
  const withService = new Set(services.map((service) => service.port));
  const wasClosed = new Set<number>();
  const open = new Set<number>();
  /** Per scope the newest scan of each make-up: an incomplete run must not
   *  replace the complete one that the next complete run is compared with. */
  const baselines = new Map<string, PortScan[]>();
  let silent = false;

  const scans = mergeRunScans(rows).sort((a, b) => a.at.getTime() - b.at.getTime());
  // Ports older than the loaded scans were open already.
  for (const service of services) {
    if (since && service.createdAt < since) open.add(service.port);
  }

  for (const scan of scans) {
    const comparable = scan.scope === null || scan.incomplete ? [] : (baselines.get(scan.scope) ?? []);
    const prev = comparable.find((baseline) => covers(baseline, scan));
    if (scan.ports.size === 0) {
      const missing = prev ? [...prev.ports].filter((p) => open.has(p)) : [];
      if (!silent && missing.length > 0) {
        silent = true;
        events.push(
          event(Kind.NO_OPEN_PORTS, Category.PORT, scan.id, scan.at, { ports: sortedPorts(missing) }),
        );
      }
      continue;
    }

    if (silent) {
      silent = false;
      const back = [...scan.ports].filter((port) => open.has(port));
      if (back.length > 0) {
        events.push(event(Kind.PORTS_BACK, Category.PORT, scan.id, scan.at, { ports: sortedPorts(back) }));
      }
    }
    // The first opening of a port with a service is already there.
    const opened = [...scan.ports].filter(
      (port) => !open.has(port) && (!withService.has(port) || wasClosed.has(port)),
    );
    if (opened.length > 0) {
      events.push(event(Kind.PORT_OPENED, Category.PORT, scan.id, scan.at, { ports: sortedPorts(opened) }));
    }
    const closed = prev
      ? [...prev.ports].filter(
          (port) =>
            open.has(port) && !scan.ports.has(port) && !answered.has(`${scan.runId}:${port}`),
        )
      : [];
    if (closed.length > 0) {
      events.push(event(Kind.PORT_CLOSED, Category.PORT, scan.id, scan.at, { ports: sortedPorts(closed) }));
    }
    for (const port of scan.ports) open.add(port);
    for (const port of closed) {
      open.delete(port);
      wasClosed.add(port);
    }
    if (scan.scope !== null && !scan.incomplete) {
      baselines.set(scan.scope, [scan, ...comparable.filter((baseline) => baseline !== prev)]);
    }
  }
  return events;
}

const change = (field: Field, from: string | null, to: string | null): AssetHistoryChangeDto[] =>
  from === to ? [] : [{ field, from, to }];

const technologyLabel = (name: string, version: string | null): string =>
  version ? `${name} ${version}` : name;

/** Technologies added, removed, or seen with another version. */
export function technologyChanges(
  before: HttpProbeRow['technologies'],
  after: HttpProbeRow['technologies'],
): AssetHistoryChangeDto[] {
  // The same technology can be reported with and without its version.
  const versions = (list: HttpProbeRow['technologies']) => {
    const map = new Map<string, string | null>();
    for (const { name, version } of list) map.set(name, version ?? map.get(name) ?? null);
    return map;
  };
  const old = versions(before);
  const current = versions(after);
  return [...new Set([...old.keys(), ...current.keys()])].sort().flatMap((name) => {
    const from = old.has(name) ? technologyLabel(name, old.get(name)!) : null;
    const to = current.has(name) ? technologyLabel(name, current.get(name)!) : null;
    // A version that is merely not reported this time did not change.
    if (from && to && (old.get(name) === null || current.get(name) === null)) return [];
    return change(Field.TECHNOLOGY, from, to).map((entry) => ({ ...entry, technology: { name } }));
  });
}

const statusLabel = (probe: HttpProbeRow): string | null =>
  probe.statusCode ? String(probe.statusCode) : null;

const isServerError = (probe: HttpProbeRow): boolean => (probe.statusCode ?? 0) >= 500;

function certificateChanges(
  before: HttpProbeRow['certificate'],
  after: NonNullable<HttpProbeRow['certificate']>,
): AssetHistoryChangeDto[] {
  const day = (date: Date | null | undefined) => date?.toISOString().slice(0, 10) ?? null;
  return [
    ...change(Field.ISSUER, before?.issuer ?? null, after.issuer),
    ...change(Field.COMMON_NAME, before?.commonName ?? null, after.commonName),
    ...change(Field.VALID_UNTIL, day(before?.notAfter), day(after.notAfter)),
    ...change(Field.FINGERPRINT, before?.fingerprint ?? null, after.fingerprint),
  ];
}

/** Changes of each website of the host, from one probe to the next. */
export function websiteEvents(
  probes: HttpProbeRow[],
  services: AssetHistoryInput['services'],
  probesSince: Date | null,
): AssetHistoryEventDto[] {
  const events: AssetHistoryEventDto[] = [];
  const createdAt = new Map(services.map((service) => [service.id, service.createdAt]));

  for (const [serviceId, rows] of groupBy(byTime(probes), (probe) => probe.serviceId)) {
    // Its first stored probe is not its first one when older ones are gone.
    const complete = !probesSince || (createdAt.get(serviceId) ?? new Date(0)) >= probesSince;
    let last: HttpProbeRow | null = null;
    let technologies: HttpProbeRow['technologies'] = [];
    let certificate: HttpProbeRow['certificate'] = null;
    let down = false;

    for (const probe of rows) {
      const at = probe.at;
      const ports = [probe.port];
      if (probe.failed) {
        if (last && !down) {
          events.push(event(Kind.WEBSITE_DOWN, Category.WEBSITE, probe.id, at, { ports }));
          down = true;
        }
        continue;
      }
      if (down) {
        events.push(event(Kind.WEBSITE_UP, Category.WEBSITE, probe.id, at, { ports }));
        down = false;
      }

      // An error page says nothing about the stack behind it.
      const seesStack: boolean = probe.technologies.length > 0 && !isServerError(probe);
      const changes = [
        ...change(Field.STATUS_CODE, last ? statusLabel(last) : null, statusLabel(probe)),
        ...change(Field.TITLE, last?.title || null, probe.title || null),
        ...change(Field.WEB_SERVER, last?.webserver || null, probe.webserver || null),
        ...(seesStack && (technologies.length > 0 || !last)
          ? technologyChanges(technologies, probe.technologies)
          : []),
      ];
      if (last && changes.length > 0) {
        events.push(event(Kind.WEBSITE_CHANGED, Category.WEBSITE, probe.id, at, { ports, changes }));
      } else if (!last && complete) {
        events.push(event(Kind.WEBSITE_FOUND, Category.WEBSITE, probe.id, at, { ports, changes }));
      }

      const seen: HttpProbeRow['certificate'] = probe.certificate?.fingerprint ? probe.certificate : null;
      if (seen && seen.fingerprint !== certificate?.fingerprint) {
        if (certificate || last || complete) {
          events.push(
            event(Kind.CERTIFICATE_CHANGED, Category.CERTIFICATE, probe.id, at, {
              ports,
              changes: certificateChanges(certificate, seen),
            }),
          );
        }
        certificate = seen;
      }
      if (seesStack) technologies = probe.technologies;
      last = probe;
    }
  }
  return events;
}

/** Addresses the host's websites were reached on, compared run by run. */
export function ipEvents(
  probes: HttpProbeRow[],
  asset: AssetHistoryInput['asset'],
  probesSince: Date | null,
): AssetHistoryEventDto[] {
  const events: AssetHistoryEventDto[] = [];
  const list = (ips: Set<string>) => [...ips].sort().join(', ');
  const complete = !probesSince || asset.createdAt >= probesSince;
  /** What the newest runs have seen so far, each with the run that started before it. */
  const runs = new Map<string, { seen: Set<string>; previous?: Set<string> }>();
  let latest: Set<string> | undefined;

  // Probe by probe: a long run reaches some websites later, and runs can overlap.
  for (const probe of byTime(probes.filter(({ ips }) => ips.length > 0))) {
    const key = probe.runId ?? probe.id;
    const run = runs.get(key) ?? { seen: new Set<string>(), previous: latest };
    if (!runs.has(key)) {
      runs.set(key, run);
      latest = run.seen;
      if (runs.size > IP_MEMORY_RUNS + 1) runs.delete([...runs.keys()][0]);
    }
    const { seen, previous } = run;
    const isNew = probe.ips.some((ip) => ![...runs.values()].some((other) => other.seen.has(ip)));
    const before = seen.size > 0 ? seen : previous;
    const from = before ? list(before) : null;
    for (const ip of probe.ips) seen.add(ip);
    // What the first run shows is only new when no older probes are gone.
    if (!isNew || !(previous || complete)) continue;
    events.push(
      event(Kind.IP_CHANGED, Category.IP, probe.id, probe.at, {
        changes: change(Field.IP, from, list(seen)),
      }),
    );
  }
  return events;
}

const FOUND_TYPES: string[] = [
  VulnerabilityEventType.DETECTED,
  VulnerabilityEventType.CREATED,
  VulnerabilityEventType.PROPOSED,
];

const FINDING_KINDS: Partial<Record<VulnerabilityEventType, Kind>> = {
  [VulnerabilityEventType.FIX_CLAIMED]: Kind.VULNERABILITY_FIX_CLAIMED,
  [VulnerabilityEventType.DISMISSED]: Kind.VULNERABILITY_DISMISSED,
  [VulnerabilityEventType.REOPENED]: Kind.VULNERABILITY_REOPENED,
  [VulnerabilityEventType.RISK_EXPIRED]: Kind.VULNERABILITY_RISK_EXPIRED,
};

/**
 * Why a finding may no longer be found at `at`. Its port being closed decides,
 * then the newest probe of that port, then the newest port scan or probe of the
 * host; observations older than a week say nothing.
 */
function goneReason(
  at: Date,
  ports: number[],
  portHistory: AssetHistoryEventDto[],
  portScans: PortScanRow[],
  probes: HttpProbeRow[],
): GoneReason {
  const isClosed = (port: number) => {
    const last = portHistory
      .filter((e) => e.at <= at && e.ports.includes(port))
      .filter((e) => e.kind === Kind.PORT_OPENED || e.kind === Kind.PORT_CLOSED)
      .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
    if (last?.kind !== Kind.PORT_CLOSED) return false;
    // A web scan can show that the port is back before the next port scan does.
    return !probes.some((p) => p.port === port && !p.failed && p.at > last.at && p.at <= at);
  };
  if (ports.length > 0 && ports.every(isClosed)) return GoneReason.PORT_CLOSED;

  const inWindow = <T extends { at: Date }>(row: T) =>
    row.at <= at && at.getTime() - row.at.getTime() <= ANSWER_WINDOW;
  const newest = (rows: Array<{ at: Date; ok: boolean }>) =>
    rows.reduce<{ at: Date; ok: boolean } | null>(
      (best, row) =>
        !best || row.at > best.at || (row.at.getTime() === best.at.getTime() && row.ok) ? row : best,
      null,
    )?.ok ?? null;
  const web = probes.filter(inWindow).map((p) => ({ at: p.at, port: p.port, ok: !p.failed }));
  const own = newest(web.filter((row) => ports.includes(row.port)));
  const answered = own ?? newest([
    ...web,
    ...mergeRunScans(portScans.filter(inWindow)).map((s) => ({ at: s.at, ok: s.ports.size > 0 })),
  ]);
  if (answered === null) return GoneReason.UNKNOWN;
  return answered ? GoneReason.HOST_ANSWERED : GoneReason.NO_ANSWER;
}

/**
 * The events of a finding since it is a confirmed one. Merging a proposal into
 * a potential finding confirms it and moves its `firstDetectedDate` to that
 * moment (`VulnerabilityReviewService.confirmPotential`); before that it was
 * only a version match, which the timeline leaves out. A merge into any other
 * finding leaves the date alone.
 */
function sinceConfirmed(finding: FindingRow, rows: FindingEventRow[]): FindingEventRow[] {
  const confirmed = rows.some(
    ({ type, at }) => type === VulnerabilityEventType.MERGED && at.getTime() === finding.foundAt.getTime(),
  );
  return confirmed ? rows.filter(({ at }) => at > finding.foundAt) : rows;
}

export function findingEvents(
  input: Pick<AssetHistoryInput, 'findings' | 'findingEvents'>,
): AssetHistoryEventDto[] {
  const byFinding = groupBy(byTime(input.findingEvents), (row) => row.vulnerabilityId);
  return input.findings.flatMap((finding) => {
    const vulnerability = {
      id: finding.id,
      name: finding.name,
      severity: finding.severity,
      cveIds: finding.cveIds ?? [],
    };
    const ports = [...new Set((finding.ports ?? []).map(Number))].filter((p) => Number.isInteger(p) && p > 0);
    const make = (kind: Kind, key: string, at: Date, rest: Partial<AssetHistoryEventDto> = {}) =>
      event(kind, Category.VULNERABILITY, key, at, { vulnerability, ports, ...rest });

    const rows = sinceConfirmed(finding, byFinding.get(finding.id) ?? []);
    const first = rows.find((row) => FOUND_TYPES.includes(row.type));
    const events = [make(Kind.VULNERABILITY_FOUND, finding.id, first?.at ?? finding.foundAt)];
    let hasGone = false;
    for (const row of rows) {
      const kind = FINDING_KINDS[row.type];
      if (kind) {
        events.push(make(kind, row.id, row.at));
      } else if (row.type === VulnerabilityEventType.STATUS_CHANGED) {
        if (row.toStatus === (VulnerabilityDetectionStatus.FIXED as string)) {
          hasGone = true;
          events.push(make(Kind.VULNERABILITY_GONE, row.id, row.at));
        } else if (row.toStatus === (VulnerabilityDetectionStatus.RESURFACED as string)) {
          events.push(make(Kind.VULNERABILITY_RESURFACED, row.id, row.at));
        }
      }
    }
    if (finding.fixedAt && !hasGone) events.push(make(Kind.VULNERABILITY_GONE, finding.id, finding.fixedAt));
    return events;
  });
}

/**
 * The status change a system comment records. Its text is the only place the
 * change is stored; the formats are those of `IssuesService.changeStatus` and
 * `VulnerabilityRemediationHandler`.
 */
export function parseIssueStatusComment(
  content: string,
): { from: string | null; to: string } | null {
  const manual = /^Status changed from (\w+) to (\w+)/.exec(content);
  if (manual) return { from: manual[1], to: manual[2] };
  if (content.startsWith('Resolved automatically:')) return { from: null, to: IssueStatus.RESOLVED };
  if (content.startsWith('Reopened:')) return { from: null, to: IssueStatus.OPEN };
  return null;
}

export function issueEvents(issues: IssueRow[], comments: IssueCommentRow[]): AssetHistoryEventDto[] {
  const byIssue = groupBy(byTime(comments), (row) => row.issueId);
  return issues.flatMap(({ id, no, title, createdAt, linkedAt }) => {
    const issue = { id, no, title };
    // Linked while it was created, or an older issue the host was added to.
    const linkedLater = linkedAt.getTime() - createdAt.getTime() > MINUTE;
    const start = linkedLater ? linkedAt : createdAt;
    const events = [
      event(linkedLater ? Kind.ISSUE_LINKED : Kind.ISSUE_CREATED, Category.ISSUE, id, start, { issue }),
    ];
    for (const comment of byIssue.get(id) ?? []) {
      const status = parseIssueStatusComment(comment.content);
      if (!status || comment.at < start) continue;
      events.push(
        event(Kind.ISSUE_STATUS_CHANGED, Category.ISSUE, comment.id, comment.at, {
          issue,
          changes: [{ field: Field.STATUS, ...status }],
        }),
      );
    }
    return events;
  });
}

/** Informational findings without a CVE: mostly detected products, not problems. */
export const isInfoFinding = ({ vulnerability }: AssetHistoryEventDto): boolean =>
  vulnerability?.severity === Severity.INFO && vulnerability.cveIds.length === 0;

/** Newest first; the id orders events of the same moment. */
const byNewest = (a: AssetHistoryCursor, b: AssetHistoryCursor): number =>
  b.at.getTime() - a.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const isPastCursor = (event: AssetHistoryEventDto, cursor: AssetHistoryCursor): boolean =>
  byNewest(event, cursor) > 0;

/**
 * Picks the port scans and probes that the events past the cursor are derived from.
 * Newer ones are left out, except those of a run that had started by then: a later
 * probe of the run can show that a port is still open.
 */
export function neededFor(
  cursor: AssetHistoryCursor | null,
  ...rows: Array<Array<{ at: Date; runId: string | null }>>
): (row: { at: Date; runId: string | null }) => boolean {
  if (!cursor) return () => true;
  const runs = new Set(rows.flat().filter((row) => row.at <= cursor.at).map((row) => row.runId));
  return (row) => row.at <= cursor.at || (row.runId !== null && runs.has(row.runId));
}

/**
 * Fills in why the findings of a page are gone. Apart from `buildAssetHistory`,
 * because it looks through all scans for each finding.
 */
export function withGoneReasons(
  page: AssetHistoryEventDto[],
  history: AssetHistoryEventDto[],
  input: Pick<AssetHistoryInput, 'portScans' | 'probes'>,
): AssetHistoryEventDto[] {
  const portHistory = history.filter((e) => e.category === Category.PORT);
  return page.map((e) =>
    e.kind === Kind.VULNERABILITY_GONE
      ? { ...e, goneReason: goneReason(e.at, e.ports, portHistory, input.portScans, input.probes) }
      : e,
  );
}

/** The timeline of the host, newest first, without the `goneReason` of its findings. */
export function buildAssetHistory(input: AssetHistoryInput): AssetHistoryEventDto[] {
  // The newest probe of a service outlives the retention. It is still what the next
  // one is compared with, but what it showed itself is too old for the timeline.
  const kept = ({ at }: AssetHistoryEventDto) => !input.probesSince || at >= input.probesSince;
  return [
    event(Kind.HOST_DISCOVERED, Category.HOST, input.asset.id, input.asset.createdAt),
    ...portEvents(input.portScans, input.services, input.probes, input.portScansSince),
    ...websiteEvents(input.probes, input.services, input.probesSince).filter(kept),
    ...ipEvents(input.probes, input.asset, input.probesSince).filter(kept),
    ...findingEvents(input),
    ...issueEvents(input.issues, input.issueComments),
  ].sort(byNewest);
}

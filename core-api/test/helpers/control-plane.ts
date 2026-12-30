/**
 * A control plane for e2e specs: a local server that behaves like contract v1.
 *
 * Importing this file turns control plane mode on against it, so it must be the
 * **first** import of a spec: `ConfigModule` reads the environment while
 * `AppModule` is being imported.
 */
import { randomInt } from 'node:crypto';
import { periodAt, periodStart } from '@/ee/workspace-credits/domain/credit-period';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

// Below Windows' dynamic range, where it reserves blocks that refuse `listen`
const PORT = randomInt(20_000, 49_000);
export const CONTROL_PLANE_SECRET = 'e2e-control-plane-secret-not-a-real-one';

process.env.CONTROL_PLANE_API_URL = `http://127.0.0.1:${PORT}/api`;
process.env.CONTROL_PLANE_SECRET = CONTROL_PLANE_SECRET;

export interface FakeEntitlements {
  limits: { monthlyCredits: number };
  features: Record<string, boolean>;
}

export interface FakePlan {
  workspaceId: string;
  planCode: string;
  periodAnchor: string;
  version: number;
  current: FakeEntitlements;
  nextPlanCode: string | null;
  next: FakeEntitlements | null;
  nextEffectiveAt: string | null;
  revokePlanCreditsIssuedBefore: string | null;
  subscription: {
    source: string;
    status: string;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: string | null;
  } | null;
}

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: { ownerUserId?: string; periodAnchor?: string };
}

export const entitlements = (
  monthlyCredits: number,
  features: Record<string, boolean> = {},
): FakeEntitlements => ({ limits: { monthlyCredits }, features });

/** The first reset of `anchor` after `at`. */
const nextReset = (anchor: Date, at: Date): Date =>
  at < anchor ? periodStart(anchor, 1) : periodAt(anchor, at).end;

export class FakeControlPlane {
  readonly requests: FakeRequest[] = [];
  readonly plans = new Map<string, FakePlan>();
  readonly owners = new Map<string, string>();
  defaultEntitlements = entitlements(1_000);
  /** Every connection is dropped. */
  down = false;
  /** Requests about these workspaces answer 500. */
  readonly failing = new Set<string>();
  /** A `PUT` about these workspaces is applied, then its connection dropped. */
  readonly losingAnswers = new Set<string>();
  /** When set, requests wait for it before being answered. */
  gate: Promise<void> | null = null;

  private version = 0;
  /** The workspaces which hold their owner's free allowance. */
  private readonly holders = new Set<string>();
  /** By owner: no new free credits before it. */
  private readonly blockedUntil = new Map<string, Date>();
  private readonly changes: { version: number; workspaceId: string }[] = [];
  private readonly server = createServer((req, res) => {
    void this.handle(req, res);
  });

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(PORT, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Back to a healthy server with an empty request log. */
  reset(): void {
    this.requests.length = 0;
    this.down = false;
    this.failing.clear();
    this.losingAnswers.clear();
    this.gate = null;
    this.defaultEntitlements = entitlements(1_000);
  }

  requestsFor(workspaceId: string, method?: string): FakeRequest[] {
    return this.requests.filter(
      (request) =>
        request.path.split('/')[4] === workspaceId && (!method || request.method === method),
    );
  }

  /** A change on the control plane: a new version, listed in `plan-changes`. */
  change(workspaceId: string, patch: Partial<FakePlan>): FakePlan {
    const known = this.plans.get(workspaceId) ?? this.blank(workspaceId, new Date().toISOString());
    const plan = { ...known, ...patch, version: ++this.version };
    this.plans.set(workspaceId, plan);
    this.changes.push({ version: plan.version, workspaceId });
    return plan;
  }

  /** The cursor after every change made so far. */
  get cursor(): string {
    return String(this.version);
  }

  /**
   * A `DELETE`. One free grant per owner and period: deleting the holder keeps
   * its owner from another one until the end of the period it was deleted in, or
   * until the grant it was still waiting for. Unlike the real server, it hands
   * the allowance to no other workspace.
   */
  remove(workspaceId: string): void {
    const plan = this.plans.get(workspaceId);
    const owner = this.owners.get(workspaceId);
    if (plan && owner && this.holders.has(workspaceId)) {
      const until = [
        nextReset(new Date(plan.periodAnchor), new Date()),
        ...(plan.nextEffectiveAt ? [new Date(plan.nextEffectiveAt)] : []),
        this.blockedUntil.get(owner) ?? new Date(0),
      ].reduce((latest, date) => (date > latest ? date : latest));
      this.blockedUntil.set(owner, until);
    }
    this.plans.delete(workspaceId);
    this.owners.delete(workspaceId);
  }

  private blank(workspaceId: string, periodAnchor: string): FakePlan {
    return {
      workspaceId,
      planCode: 'free',
      periodAnchor,
      version: 0,
      current: this.defaultEntitlements,
      nextPlanCode: null,
      next: null,
      nextEffectiveAt: null,
      revokePlanCreditsIssuedBefore: null,
      subscription: null,
    };
  }

  private register(workspaceId: string, body: FakeRequest['body']): FakePlan {
    const ownerUserId = String(body.ownerUserId);
    const known = this.plans.get(workspaceId);
    if (known) {
      this.owners.set(workspaceId, ownerUserId);
      return known;
    }
    const holdsFreeAllowance = ![...this.owners].some(
      ([id, owner]) => owner === ownerUserId && this.holders.has(id),
    );
    this.owners.set(workspaceId, ownerUserId);
    if (holdsFreeAllowance) this.holders.add(workspaceId);
    else this.holders.delete(workspaceId);

    const now = new Date();
    const until = this.blockedUntil.get(ownerUserId);
    // It holds the allowance, but the credits come with its first reset from `until`
    const withheld = holdsFreeAllowance && until && until > now ? until : null;
    return this.change(workspaceId, {
      periodAnchor: String(body.periodAnchor),
      ...((!holdsFreeAllowance || withheld) && {
        current: entitlements(0),
        revokePlanCreditsIssuedBefore: now.toISOString(),
      }),
      ...(withheld && {
        nextPlanCode: 'free',
        next: this.defaultEntitlements,
        nextEffectiveAt: nextReset(
          new Date(String(body.periodAnchor)),
          new Date(Math.max(now.getTime(), withheld.getTime() - 1)),
        ).toISOString(),
      }),
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const url = new URL(req.url ?? '/', 'http://control-plane');
    const request: FakeRequest = {
      method: req.method ?? '',
      path: url.pathname,
      query: url.searchParams,
      body: text ? (JSON.parse(text) as FakeRequest['body']) : {},
    };
    this.requests.push(request);

    if (this.gate) await this.gate;
    if (this.down) {
      req.socket.destroy();
      return;
    }
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${CONTROL_PLANE_SECRET}`) return send(401);

    // /api/v1/<resource>[/<id>[/plan]]
    const [, , , resource, id] = url.pathname.split('/');
    if (resource === 'default-plan') {
      return send(200, {
        planCode: 'free',
        planVersionNo: 1,
        entitlements: this.defaultEntitlements,
      });
    }
    if (resource === 'plan-changes') {
      const after = Number(url.searchParams.get('cursor') ?? 0);
      const page = this.changes
        .filter((change) => change.version > after)
        .slice(0, Number(url.searchParams.get('limit')));
      return send(200, {
        workspaceIds: [...new Set(page.map((change) => change.workspaceId))],
        nextCursor: String(page.at(-1)?.version ?? after),
      });
    }
    if (resource !== 'workspaces' || !id) return send(404);
    if (this.failing.has(id)) return send(500);
    if (request.method === 'PUT') {
      const registered = this.register(id, request.body);
      if (!this.losingAnswers.has(id)) return send(200, registered);
      req.socket.destroy();
      return;
    }
    const plan = this.plans.get(id);
    if (!plan) return send(404);
    if (request.method === 'DELETE') {
      this.remove(id);
      return send(204);
    }
    return send(200, plan);
  }
}

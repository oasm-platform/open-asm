import { NotificationsService } from '@/modules/notifications/notifications.service';
import { RedisService } from '@/services/redis/redis.service';
import { randomBytes, randomInt } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { wsHeaders } from './helpers/auth';
import {
  cleanupE2eData,
  createUser,
  createUserWithWorkspace,
  createWorkspace,
  type TestUser,
  type TestWorkspace,
} from './helpers/workspace';

/**
 * Workspace API keys end to end: real Postgres, real Redis, the real guard
 * chain (AuthGuard → ApiKeyAccessGuard → WorkspacePermissionGuard).
 *
 * Proofs:
 *  1. Issuing: scopes beyond the issuer, forbidden scopes and a >365-day
 *     expiry are 400; the read preset expands to the `.read` keys the member
 *     holds; no expiry means a key that never expires; the token is in the
 *     create response only and the hash never leaves; the 26th key that is not
 *     expired (disabled ones count) is 400 and deleting a key frees a slot.
 *  2. Authentication: Bearer and `x-oasm-api-key` both work; a Bearer without
 *     the `oasm_` prefix is not a key; malformed, unknown, disabled, expired,
 *     removed-owner and banned-owner keys all get the same 401 body; 20 wrong
 *     tokens from one IP turn the 21st wrong token into a 429 while a valid
 *     key from that IP still works; one key gets one request per second with
 *     Retry-After, and no total cap.
 *  3. Permissions: a key reaches what its scopes allow; a demoted owner
 *     weakens the key on the next call and `GET /api-keys` reports it, a
 *     restored owner recovers it; a key is bound to its own workspace.
 *  4. Allow-list: unmarked routes are 403 for a key even with scopes, while a
 *     cookie still reaches a marked route.
 *  5. Management: own keys only without `apikey.manage` (404, not 403),
 *     workspace-wide listing and disabling, enabling and deleting with it
 *     (editing stays with the owner), idempotent disable/enable, and no key
 *     management with a key.
 *  5b. Lifecycle: a disabled key is refused with the same 401 body at its next
 *     request and works again once enabled, again and again; an expired key
 *     cannot be enabled (409); a deleted key is 401 and then 404; editing the
 *     scopes narrows or widens the key on the very next request, never beyond
 *     what the owner holds now.
 *  6. MCP: a tool needing a permission the key lacks is not executed, a
 *     session belongs to the key that opened it, and a cookie is refused.
 *
 * Every key request is spaced more than a second from the previous request of
 * the same key (`paced`), since the per-key REST throttle would otherwise turn
 * unrelated assertions into 429s (MCP routes are not throttled; one case sends
 * the MCP handshake unspaced on purpose). Key requests carry an X-Forwarded-For from a
 * reserved test range, with loopback trusted as a proxy for the duration of
 * the suite, so the per-IP failure counter of each scenario is its own and
 * never the developer's localhost counter.
 */

/** One request per second per key on the REST API (MCP is exempt); this margin keeps paced calls clear of it. */
const KEY_SPACING_MS = 1_150;
const FORBIDDEN_FOR_KEYS = 'This endpoint is not available to API keys';
const BASE62 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

interface ApiKeyView {
  id: string;
  name: string;
  publicId: string;
  lastChars: string;
  scopes: string[];
  effectiveScopes: string[];
  isDegraded: boolean;
  permissionType: 'all' | 'read' | 'custom';
  status: 'active' | 'disabled' | 'expired';
  expiresAt: string | null;
  disabledAt: string | null;
  owner: { id: string; name: string };
}

interface CreatedKey {
  apiKey: ApiKeyView;
  token: string;
}

interface IssueBody {
  name?: string;
  preset?: 'read' | 'write';
  scopes?: string[];
  expiresAt?: string;
}

type KeyHeader = 'x-oasm-api-key' | 'bearer';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function base62(length: number): string {
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => BASE62[b % BASE62.length]).join('');
}

/** A well-formed token no key was ever issued for. */
const unknownToken = () => `oasm_${base62(12)}_${base62(43)}`;

/** An address from 198.18.0.0/15 (RFC 2544 benchmarking), fresh per scenario. */
const freshIp = () =>
  `198.${18 + randomInt(0, 2)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;

/** Error bodies minus anything that may legitimately differ per request. */
function stableBody(body: unknown): Record<string, unknown> {
  const copy = { ...(body as Record<string, unknown>) };
  for (const volatile of ['timestamp', 'path', 'requestId', 'traceId']) {
    delete copy[volatile];
  }
  return copy;
}

interface SseEvent {
  event: string;
  data: string;
}

/** Minimal SSE reader for the MCP transport: supertest buffers, this streams. */
class SseStream {
  private readonly events: SseEvent[] = [];
  private waiters: Array<() => void> = [];

  private constructor(private readonly req: http.ClientRequest) {}

  static open(url: string, headers: Record<string, string>): Promise<SseStream> {
    return new Promise((resolve, reject) => {
      const req = http.get(url, { headers }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`SSE connection answered ${res.statusCode}`));
          return;
        }
        const stream = new SseStream(req);
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk.replace(/\r\n/g, '\n');
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const raw = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            stream.push(raw);
          }
        });
        resolve(stream);
      });
      req.on('error', reject);
    });
  }

  private push(raw: string): void {
    let event = 'message';
    const data: string[] = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length === 0) return;
    this.events.push({ event, data: data.join('\n') });
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((wake) => wake());
  }

  /** The first event (already received or still to come) matching `predicate`. */
  async next(
    predicate: (event: SseEvent) => boolean,
    timeoutMs = 15_000,
  ): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.events.findIndex(predicate);
      if (index >= 0) return this.events.splice(index, 1)[0];
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Timed out waiting for an SSE event');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.req.destroy();
  }
}

describe('Workspace API keys', () => {
  jest.setTimeout(120_000);

  let app: TestApp;
  let server: http.Server;
  let dataSource: DataSource;
  let baseUrl: string;
  let previousTrustedProxies: string | undefined;

  /** Default client address of this run's key requests. */
  const suiteIp = freshIp();
  const workspaceIds: string[] = [];
  const userIds: string[] = [];
  /** When each token's last request finished, for `paced`. */
  const lastKeyUse = new Map<string, number>();
  const capturedInviteTokens = new Map<string, string>();

  // Owner of workspace A (wildcard) and also of workspace B.
  let owner: TestUser;
  let workspaceA: TestWorkspace;
  let workspaceB: TestWorkspace;
  // A member of A holding only the "keys-member" group.
  let member: TestUser;
  let memberId: string;
  let memberGroupId: string;
  const MEMBER_GROUP = ['asset.write', 'target.read', 'apikey.write'];

  const ownerHeaders = () => wsHeaders(owner.cookie, workspaceA.id);
  const memberHeaders = () => wsHeaders(member.cookie, workspaceA.id);

  /** POST /api-keys with a session; returns the raw response. */
  const issueRaw = (headers: Record<string, string>, body: IssueBody) =>
    request(server)
      .post('/api/api-keys')
      .set(headers)
      .send({ name: 'e2e key', ...body });

  const issue = async (
    headers: Record<string, string>,
    body: IssueBody,
  ): Promise<CreatedKey> => {
    const res = await issueRaw(headers, body);
    expect(res.status).toBe(201);
    return res.body as CreatedKey;
  };

  /** Waits until the key's previous request is more than a second old. */
  const paced = async (token: string): Promise<void> => {
    const last = lastKeyUse.get(token);
    if (last !== undefined) {
      const wait = last + KEY_SPACING_MS - Date.now();
      if (wait > 0) await sleep(wait);
    }
  };

  /**
   * Sends a request authenticated by `token` only (no cookie), spaced from
   * the key's previous request.
   */
  const asKey = async (
    token: string,
    build: (agent: ReturnType<typeof request>) => request.Test,
    options: { header?: KeyHeader; ip?: string; pace?: boolean } = {},
  ): Promise<request.Response> => {
    const { header = 'x-oasm-api-key', ip = suiteIp, pace = true } = options;
    if (pace) await paced(token);
    const test = build(request(server)).set('X-Forwarded-For', ip);
    if (header === 'bearer') test.set('Authorization', `Bearer ${token}`);
    else test.set('x-oasm-api-key', token);
    const res = await test;
    lastKeyUse.set(token, Date.now());
    return res;
  };

  /** Invites `user` into `workspace` with `permissionIds` and accepts over HTTP. */
  const addMember = async (
    user: TestUser,
    workspace: TestWorkspace,
    inviter: TestUser,
    permissionIds: string[],
  ): Promise<string> => {
    await request(server)
      .post('/api/workspaces/invitations')
      .set(wsHeaders(inviter.cookie, workspace.id))
      .send({ emails: [user.email], permissionIds })
      .expect(201);
    const token = capturedInviteTokens.get(user.userId);
    if (!token) throw new Error('Invitation token was not captured');
    await request(server)
      .post('/api/workspaces/invitations/accept')
      .set('Cookie', user.cookie)
      .send({ token })
      .expect(201);
    const members = await request(server)
      .get('/api/workspaces/members')
      .set(wsHeaders(inviter.cookie, workspace.id))
      .expect(200);
    const row = (members.body as Array<{ id: string; user?: { id: string } }>).find(
      (m) => m.user?.id === user.userId,
    );
    if (!row) throw new Error('Invited member not found in the workspace');
    return row.id;
  };

  const createGroup = async (
    workspace: TestWorkspace,
    by: TestUser,
    name: string,
    permissions: string[],
  ): Promise<string> => {
    const res = await request(server)
      .post('/api/workspaces/permissions')
      .set(wsHeaders(by.cookie, workspace.id))
      .send({ name, permissions })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  const setGroupPermissions = (groupId: string, permissions: string[]) =>
    request(server)
      .patch(`/api/workspaces/permissions/${groupId}`)
      .set(ownerHeaders())
      .send({ permissions })
      .expect(200);

  /**
   * POST /api-keys/<action> with a list of ids, answering `{ count }`. The row
   * menu of the console sends a list of one.
   */
  const bulk = (
    headers: Record<string, string>,
    action: 'disable' | 'enable' | 'delete',
    ids: string[],
  ) => request(server).post(`/api/api-keys/${action}`).set(headers).send({ ids });

  /** One key as the session of `headers` sees it. */
  const keyView = async (headers: Record<string, string>, id: string): Promise<ApiKeyView> => {
    const res = await request(server).get(`/api/api-keys/${id}`).set(headers).expect(200);
    return res.body as ApiKeyView;
  };

  const ownKeys = async (headers: Record<string, string>) => {
    const res = await request(server)
      .get('/api/api-keys')
      .set(headers)
      .expect(200);
    return res.body as ApiKeyView[];
  };

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;

    // A real port: the MCP transport is a long-lived SSE stream supertest
    // cannot read incrementally. supertest reuses the listening address.
    await app.app.listen(0, '127.0.0.1');
    server = app.app.getHttpServer() as http.Server;
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Loopback acts as the proxy so X-Forwarded-For picks each scenario's
    // client address. requestClientIp reads this on every request.
    previousTrustedProxies = process.env.TRUSTED_PROXIES;
    process.env.TRUSTED_PROXIES = '127.0.0.1,::1,::ffff:127.0.0.1';

    // The invitation token only travels in the invitee's notification.
    const notifications = app.app.get(NotificationsService, { strict: false });
    const create = notifications.createNotification.bind(notifications);
    jest
      .spyOn(notifications, 'createNotification')
      .mockImplementation(async (body) => {
        const metadata = body.metadata as { token?: string } | undefined;
        if (metadata?.token) {
          for (const recipient of body.recipients ?? []) {
            capturedInviteTokens.set(recipient, metadata.token);
          }
        }
        return create(body);
      });

    const ownerCtx = await createUserWithWorkspace(server, 'apikeys-owner');
    owner = ownerCtx.user;
    workspaceA = ownerCtx.workspace;
    workspaceB = await createWorkspace(server, owner, `e2e-apikeys-b-${Date.now()}`);
    workspaceIds.push(workspaceA.id, workspaceB.id);
    userIds.push(owner.userId);

    member = await createUser(server, { name: 'E2E keys member' });
    userIds.push(member.userId);
    memberGroupId = await createGroup(workspaceA, owner, 'e2e-keys-member', MEMBER_GROUP);
    memberId = await addMember(member, workspaceA, owner, [memberGroupId]);
  });

  afterAll(async () => {
    if (previousTrustedProxies === undefined) delete process.env.TRUSTED_PROXIES;
    else process.env.TRUSTED_PROXIES = previousTrustedProxies;
    jest.restoreAllMocks();
    try {
      if (dataSource) await cleanupE2eData(dataSource, { workspaceIds, userIds });
    } finally {
      await closeTestApp(app?.app);
    }
  });

  // ---------------------------------------------------------------------------
  // Issuing
  // ---------------------------------------------------------------------------

  describe('issuing', () => {
    it('refuses scopes the member does not hold', async () => {
      await issueRaw(memberHeaders(), { scopes: ['vulnerability.read'] }).expect(400);
      await issueRaw(memberHeaders(), { scopes: ['asset.read', 'project.write'] }).expect(400);
    });

    it.each([
      ['apikey.write'],
      ['apikey.manage'],
      ['member.write'],
      ['invitation.write'],
      ['workspace.delete'],
      ['workspace.config'],
      ['integration.read'],
      ['integration.write'],
      ['proxy.write'],
      ['worker.read'],
      ['agent.write'],
      ['artifact.manage'],
      ['job.delete'],
      ['audit.read'],
      ['*'],
    ])(
      'refuses the forbidden scope %s even to the workspace owner',
      async (scope) => {
        await issueRaw(ownerHeaders(), { scopes: [scope] }).expect(400);
      },
    );

    it('keeps every forbidden scope out of the presets, whatever the owner holds', async () => {
      const forbidden = [
        'workspace.config',
        'integration.read',
        'integration.write',
        'proxy.read',
        'proxy.write',
        'worker.read',
        'worker.write',
        'agent.write',
        'artifact.manage',
        'job.delete',
        'audit.read',
      ];
      for (const preset of ['read', 'write'] as const) {
        const { apiKey } = await issue(ownerHeaders(), { preset });
        expect(apiKey.scopes.filter((scope) => forbidden.includes(scope))).toEqual([]);
      }
    });

    it('expands the read preset to the .read keys the member holds', async () => {
      const { apiKey } = await issue(memberHeaders(), { preset: 'read' });

      // asset.write counts as asset.read; apikey.write is not a read key
      expect([...apiKey.scopes].sort()).toEqual(['asset.read', 'target.read']);
      expect(apiKey.scopes.every((scope) => scope.endsWith('.read'))).toBe(true);
    });

    it('reports permissionType all, read or custom, inferred from the scopes', async () => {
      const all = await issue(memberHeaders(), { name: 'type all', preset: 'write' });
      const read = await issue(memberHeaders(), { name: 'type read', preset: 'read' });
      const custom = await issue(memberHeaders(), { name: 'type custom', scopes: ['asset.write'] });

      // apikey.write is forbidden for a key, so the write preset is asset.write + target.read
      expect([...all.apiKey.scopes].sort()).toEqual(['asset.write', 'target.read']);
      expect(all.apiKey.permissionType).toBe('all');
      expect(read.apiKey.permissionType).toBe('read');
      expect(custom.apiKey.permissionType).toBe('custom');

      const listed = await ownKeys(memberHeaders());
      const typeOf = (id: string) => listed.find((k) => k.id === id)?.permissionType;
      expect(typeOf(all.apiKey.id)).toBe('all');
      expect(typeOf(read.apiKey.id)).toBe('read');
      expect(typeOf(custom.apiKey.id)).toBe('custom');

      const workspace = await request(server)
        .get('/api/api-keys/workspace')
        .query({ memberId, limit: 100 })
        .set(ownerHeaders())
        .expect(200);
      const rows = (workspace.body as { data: ApiKeyView[] }).data;
      expect(rows.find((k) => k.id === all.apiKey.id)?.permissionType).toBe('all');
      expect(rows.find((k) => k.id === read.apiKey.id)?.permissionType).toBe('read');
      expect(rows.find((k) => k.id === custom.apiKey.id)?.permissionType).toBe('custom');
    });

    it('issues a key that never expires when expiresAt is omitted', async () => {
      const { apiKey, token } = await issue(ownerHeaders(), { scopes: ['asset.read'] });

      expect(apiKey.expiresAt).toBeNull();
      expect(apiKey.status).toBe('active');
      await asKey(token, (r) => r.get('/api/assets')).then((res) =>
        expect(res.status).toBe(200),
      );
    });

    it('refuses an expiry more than 365 days ahead', async () => {
      const tooFar = new Date(Date.now() + 366 * 24 * 60 * 60 * 1000).toISOString();
      await issueRaw(ownerHeaders(), { scopes: ['asset.read'], expiresAt: tooFar }).expect(400);

      const inRange = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      const { apiKey } = await issue(ownerHeaders(), { scopes: ['asset.read'], expiresAt: inRange });
      expect(apiKey.expiresAt).not.toBeNull();
    });

    it('refuses an unknown body field: a misspelt expires_at must not issue a key that never expires', async () => {
      const before = (await ownKeys(ownerHeaders())).length;

      const res = await request(server)
        .post('/api/api-keys')
        .set(ownerHeaders())
        .send({ name: 'typo', scopes: ['asset.read'], expires_at: '2027-01-01T00:00:00Z' })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain('expires_at');
      expect(JSON.stringify(res.body)).not.toContain('2027-01-01');
      expect(await ownKeys(ownerHeaders())).toHaveLength(before);
    });

    it('refuses an expiry without a zone, an empty scopes list and a preset together with scopes', async () => {
      await issueRaw(ownerHeaders(), { scopes: ['asset.read'], expiresAt: '2030-01-01' }).expect(400);
      await issueRaw(ownerHeaders(), {
        scopes: ['asset.read'],
        expiresAt: '2030-01-01T00:00:00',
      }).expect(400);
      await issueRaw(ownerHeaders(), { scopes: [] }).expect(400);
      await issueRaw(ownerHeaders(), { preset: 'read', scopes: ['asset.read'] }).expect(400);
    });

    it('refuses a name of only whitespace and trims the one it keeps', async () => {
      await issueRaw(ownerHeaders(), { name: '   ', scopes: ['asset.read'] }).expect(400);

      const { apiKey } = await issue(ownerHeaders(), { name: '  padded  ', scopes: ['asset.read'] });
      expect(apiKey.name).toBe('padded');
    });

    it('forbids caching the response that carries the token', async () => {
      const res = await issueRaw(ownerHeaders(), { scopes: ['asset.read'] }).expect(201);

      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['pragma']).toBe('no-cache');
    });

    it('shows the token in the create response only and never the hash', async () => {
      const created = await issue(ownerHeaders(), { name: 'one-time token', scopes: ['asset.read'] });
      const secret = created.token.split('_')[2];

      expect(created.token).toMatch(/^oasm_[0-9A-Za-z]{12}_[0-9A-Za-z]{43}$/);
      expect(created.token.split('_')[1]).toBe(created.apiKey.publicId);
      expect(created.apiKey).not.toHaveProperty('secretHash');
      expect(created.apiKey).not.toHaveProperty('token');
      // Only the last 3 characters of the secret are kept, to recognise the key in a list
      expect(created.apiKey.lastChars).toBe(created.token.slice(-3));

      const list = await request(server).get('/api/api-keys').set(ownerHeaders()).expect(200);
      const one = await request(server)
        .get(`/api/api-keys/${created.apiKey.id}`)
        .set(ownerHeaders())
        .expect(200);
      const workspaceList = await request(server)
        .get('/api/api-keys/workspace')
        .query({ limit: 100 })
        .set(ownerHeaders())
        .expect(200);

      for (const body of [list.text, one.text, workspaceList.text]) {
        expect(body).not.toContain(created.token);
        expect(body).not.toContain(secret);
        expect(body).not.toContain('secretHash');
        expect(body).not.toMatch(/"token"\s*:/);
      }
      expect((list.body as ApiKeyView[]).map((k) => k.id)).toContain(created.apiKey.id);
      expect((one.body as ApiKeyView).id).toBe(created.apiKey.id);
      const fromList = (list.body as ApiKeyView[]).find((k) => k.id === created.apiKey.id);
      const fromWorkspace = (workspaceList.body as { data: ApiKeyView[] }).data.find(
        (k) => k.id === created.apiKey.id,
      );
      expect(fromList?.lastChars).toBe(created.apiKey.lastChars);
      expect((one.body as ApiKeyView).lastChars).toBe(created.apiKey.lastChars);
      expect(fromWorkspace?.lastChars).toBe(created.apiKey.lastChars);
      for (const view of [fromList, one.body as ApiKeyView, fromWorkspace]) {
        expect(view?.publicId).toBe(created.apiKey.publicId);
        // No field holds the secret: lastChars is a 3-character tail, never the 43-character secret
        expect(Object.values(view ?? {}).filter((v) => typeof v === 'string')).not.toContain(secret);
        expect(JSON.stringify(view)).not.toContain(secret);
      }
    });

    it('refuses the 26th key of a member; disabled keys count, deleting one frees a slot, enabling needs no room', async () => {
      const capped = await createUserWithWorkspace(server, 'apikeys-cap');
      workspaceIds.push(capped.workspace.id);
      userIds.push(capped.user.userId);

      const ids: string[] = [];
      for (let i = 1; i <= 25; i++) {
        const res = await issueRaw(capped.headers, { name: `cap ${i}`, scopes: ['asset.read'] }).expect(201);
        ids.push((res.body as CreatedKey).apiKey.id);
      }
      const res = await issueRaw(capped.headers, { name: 'cap 26', scopes: ['asset.read'] }).expect(400);
      expect(JSON.stringify(res.body)).toContain('API key limit reached');

      // Disabling does not free a slot: the key is still the member's, and can come back
      await bulk(capped.headers, 'disable', [ids[0]]).expect(200);
      await issueRaw(capped.headers, { name: 'cap 26 again', scopes: ['asset.read'] }).expect(400);
      // so enabling it at the cap needs no room
      const enabled = await bulk(capped.headers, 'enable', [ids[0]]).expect(200);
      expect(enabled.body).toEqual({ count: 1 });
      expect((await keyView(capped.headers, ids[0])).status).toBe('active');

      // Deleting one does
      await bulk(capped.headers, 'delete', [ids[1]]).expect(200);
      await issueRaw(capped.headers, { name: 'cap fits', scopes: ['asset.read'] }).expect(201);
      await issueRaw(capped.headers, { name: 'cap full again', scopes: ['asset.read'] }).expect(400);
    });

    it('never lets parallel issues overshoot the 25-key limit', async () => {
      const racing = await createUserWithWorkspace(server, 'apikeys-race');
      workspaceIds.push(racing.workspace.id);
      userIds.push(racing.user.userId);

      // Session-authenticated management calls are not throttled per key
      const responses = await Promise.all(
        Array.from({ length: 35 }, (_, i) =>
          issueRaw(racing.headers, { name: `race ${i}`, scopes: ['asset.read'] }),
        ),
      );

      const statuses = responses.map((res) => res.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(25);
      expect(statuses.filter((s) => s === 400)).toHaveLength(10);
      const active = (await ownKeys(racing.headers)).filter((k) => k.status === 'active');
      expect(active).toHaveLength(25);
    });
  });

  // ---------------------------------------------------------------------------
  // Authentication
  // ---------------------------------------------------------------------------

  describe('authentication', () => {
    let readKey: CreatedKey;

    beforeAll(async () => {
      readKey = await issue(ownerHeaders(), { name: 'auth key', scopes: ['asset.read'] });
    });

    it('accepts the key as a Bearer token and in x-oasm-api-key', async () => {
      const viaBearer = await asKey(readKey.token, (r) => r.get('/api/assets'), {
        header: 'bearer',
      });
      expect(viaBearer.status).toBe(200);

      const viaHeader = await asKey(readKey.token, (r) => r.get('/api/assets'));
      expect(viaHeader.status).toBe(200);
    });

    it('ignores a Bearer token without the oasm_ prefix', async () => {
      // With a cookie the session authenticates: the Bearer is not a key,
      // or this session-only route would be refused to it
      await request(server)
        .get('/api/workspaces')
        .set('Cookie', owner.cookie)
        .set('Authorization', 'Bearer not-an-oasm-token')
        .expect(200);

      // Without one it is a missing session, never a failed key attempt:
      // more than the failure limit of them leaves the IP unblocked
      const ip = freshIp();
      for (let i = 0; i < 21; i++) {
        await request(server)
          .get('/api/assets')
          .set('X-Forwarded-For', ip)
          .set('Authorization', 'Bearer some-other-credential')
          .expect(401);
      }
      const after = await asKey(readKey.token, (r) => r.get('/api/assets'), { ip });
      expect(after.status).toBe(200);
    });

    it('answers malformed, unknown, disabled and expired keys with the same 401 body', async () => {
      const ip = freshIp();
      const disabled = await issue(ownerHeaders(), { name: 'to disable', scopes: ['asset.read'] });
      await bulk(ownerHeaders(), 'disable', [disabled.apiKey.id]).expect(200);
      const expiring = await issue(ownerHeaders(), {
        name: 'expiring',
        scopes: ['asset.read'],
        expiresAt: new Date(Date.now() + 2_000).toISOString(),
      });
      // Wrong secret behind a real public id
      const wrongSecret = `oasm_${readKey.apiKey.publicId}_${base62(43)}`;

      await sleep(2_500);

      const tokens = {
        malformed: 'oasm_not-a-real-key',
        notPrefixed: 'definitely-not-a-key',
        unknown: unknownToken(),
        wrongSecret,
        disabled: disabled.token,
        expired: expiring.token,
      };
      const bodies: Record<string, unknown> = {};
      for (const [label, token] of Object.entries(tokens)) {
        const res = await asKey(token, (r) => r.get('/api/assets'), { ip, pace: false });
        expect({ label, status: res.status }).toEqual({ label, status: 401 });
        bodies[label] = stableBody(res.body);
      }

      const reference = bodies.unknown;
      expect(JSON.stringify(reference)).toContain('Invalid API key');
      for (const [label, body] of Object.entries(bodies)) {
        expect({ label, body }).toEqual({ label, body: reference });
      }
    });

    it('answers 429 to the 21st wrong token from one IP, while a valid key from that IP still works', async () => {
      const ip = freshIp();
      for (let i = 0; i < 20; i++) {
        const res = await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false });
        expect(res.status).toBe(401);
      }

      const blocked = await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false });
      expect(blocked.status).toBe(429);

      // The limit is counted after a failed attempt and never stands in front
      // of a valid key: the key authenticates from the blocked address too,
      // so spraying wrong tokens cannot lock its owner out
      const validFromBlocked = await asKey(readKey.token, (r) => r.get('/api/assets'), { ip });
      expect(validFromBlocked.status).toBe(200);

      // Wrong tokens stay refused from that address, and another address has
      // its own counter
      const stillBlocked = await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false });
      expect(stillBlocked.status).toBe(429);
      const wrongElsewhere = await asKey(unknownToken(), (r) => r.get('/api/assets'), {
        ip: freshIp(),
        pace: false,
      });
      expect(wrongElsewhere.status).toBe(401);

      // Our own counter; it would expire in 5 minutes anyway
      const redis = app.app.get(RedisService, { strict: false }).client;
      await redis.del(`api-key-auth-fail:${ip}`);
    });

    it('gives every failure counter a ttl', async () => {
      const ip = freshIp();
      await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false });

      const redis = app.app.get(RedisService, { strict: false }).client;
      const ttl = await redis.ttl(`api-key-auth-fail:${ip}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(300);
      await redis.del(`api-key-auth-fail:${ip}`);
    });

    it('throttles one key to one request per second with Retry-After', async () => {
      await paced(readKey.token);
      const first = await asKey(readKey.token, (r) => r.get('/api/assets'), { pace: false });
      const second = await asKey(readKey.token, (r) => r.get('/api/assets'), { pace: false });

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(Number(second.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(second.body)).toContain('API key rate limit exceeded');

      await sleep(KEY_SPACING_MS);
      const later = await asKey(readKey.token, (r) => r.get('/api/assets'), { pace: false });
      expect(later.status).toBe(200);
    });

    it('never blocks 30 calls spaced more than a second apart (no total cap)', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 30; i++) {
        const res = await asKey(readKey.token, (r) => r.get('/api/assets'));
        statuses.push(res.status);
      }
      expect(statuses).toEqual(Array<number>(30).fill(200));
    });
  });

  // ---------------------------------------------------------------------------
  // Permissions
  // ---------------------------------------------------------------------------

  describe('permissions', () => {
    it('lets an asset.read key read assets but not run asset writes', async () => {
      const { token } = await issue(memberHeaders(), { name: 'reader', scopes: ['asset.read'] });

      const read = await asKey(token, (r) => r.get('/api/assets'));
      expect(read.status).toBe(200);

      const write = await asKey(token, (r) =>
        r.post('/api/assets/url/discover').send({ targetIds: [] }),
      );
      expect(write.status).toBe(403);
    });

    it('narrows a key on the next request when its owner is demoted, and recovers on restore', async () => {
      const { apiKey, token } = await issue(memberHeaders(), {
        name: 'writer',
        scopes: ['asset.write'],
      });
      // An invalid body: authorised requests stop at validation (400), so the
      // write route is probed without starting a scan
      const probeWrite = () =>
        asKey(token, (r) => r.post('/api/assets/url/discover').send({}));

      expect((await probeWrite()).status).toBe(400);

      try {
        await setGroupPermissions(memberGroupId, ['asset.read', 'target.read', 'apikey.write']);

        expect((await probeWrite()).status).toBe(403);
        expect((await asKey(token, (r) => r.get('/api/assets'))).status).toBe(200);

        const degraded = (await ownKeys(memberHeaders())).find((k) => k.id === apiKey.id);
        expect(degraded).toMatchObject({
          scopes: ['asset.write'],
          effectiveScopes: ['asset.read'],
          isDegraded: true,
          status: 'active',
        });
      } finally {
        await setGroupPermissions(memberGroupId, MEMBER_GROUP);
      }

      expect((await probeWrite()).status).toBe(400);
      const restored = (await ownKeys(memberHeaders())).find((k) => k.id === apiKey.id);
      expect(restored).toMatchObject({
        scopes: ['asset.write'],
        effectiveScopes: ['asset.write'],
        isDegraded: false,
      });
    });

    it('stops a key whose owner is removed from the workspace', async () => {
      const leaver = await createUser(server, { name: 'E2E keys leaver' });
      userIds.push(leaver.userId);
      const leaverMemberId = await addMember(leaver, workspaceA, owner, [memberGroupId]);
      const { token } = await issue(wsHeaders(leaver.cookie, workspaceA.id), {
        name: 'leaver key',
        scopes: ['asset.read'],
      });
      const ip = freshIp();
      const reference = stableBody(
        (await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false })).body,
      );

      expect((await asKey(token, (r) => r.get('/api/assets'), { ip })).status).toBe(200);

      await request(server)
        .delete(`/api/workspaces/members/${leaverMemberId}`)
        .set(ownerHeaders())
        .expect(200);

      const after = await asKey(token, (r) => r.get('/api/assets'), { ip });
      expect(after.status).toBe(401);
      expect(stableBody(after.body)).toEqual(reference);
    });

    it('stops a key whose owner is banned', async () => {
      const banned = await createUserWithWorkspace(server, 'apikeys-banned');
      workspaceIds.push(banned.workspace.id);
      userIds.push(banned.user.userId);
      const { token } = await issue(banned.headers, { name: 'banned key', scopes: ['asset.read'] });
      const ip = freshIp();
      const reference = stableBody(
        (await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false })).body,
      );

      expect((await asKey(token, (r) => r.get('/api/assets'), { ip })).status).toBe(200);

      // What better-auth's admin ban writes; the test database has no admin
      await dataSource.query(
        'UPDATE users SET banned = true, "banExpires" = NULL WHERE id = $1',
        [banned.user.userId],
      );

      const after = await asKey(token, (r) => r.get('/api/assets'), { ip });
      expect(after.status).toBe(401);
      expect(stableBody(after.body)).toEqual(reference);
    });

    it('refuses a key on another workspace of its owner', async () => {
      const { token } = await issue(ownerHeaders(), { name: 'bound to A', preset: 'read' });

      const other = await asKey(token, (r) =>
        r.get('/api/assets').set('X-Workspace-Id', workspaceB.id),
      );
      expect(other.status).toBe(403);

      // Its own workspace, implied or named, works
      expect((await asKey(token, (r) => r.get('/api/assets'))).status).toBe(200);
      const named = await asKey(token, (r) =>
        r.get('/api/assets').set('X-Workspace-Id', workspaceA.id),
      );
      expect(named.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------
  // Allow-list
  // ---------------------------------------------------------------------------

  describe('allow-list', () => {
    let wideKey: CreatedKey;

    beforeAll(async () => {
      // Everything a key may carry: the refusals below are about the route
      wideKey = await issue(ownerHeaders(), { name: 'wide', preset: 'write' });
      expect(wideKey.apiKey.scopes.length).toBeGreaterThan(10);
    });

    it.each([
      ['GET /agents/conversations', (r: ReturnType<typeof request>) => r.get('/api/agents/conversations')],
      ['PATCH /workspaces/members/:id', (r: ReturnType<typeof request>) =>
        r.patch('/api/workspaces/members/00000000-0000-4000-8000-000000000000').send({ permissionIds: [] })],
      ['POST /api-keys', (r: ReturnType<typeof request>) =>
        r.post('/api/api-keys').send({ name: 'from a key', preset: 'read' })],
      ['GET /workspaces', (r: ReturnType<typeof request>) => r.get('/api/workspaces')],
      ['GET /attack-surface/schema', (r: ReturnType<typeof request>) => r.get('/api/attack-surface/schema')],
    ])('refuses %s to a key that holds scopes', async (_route, build) => {
      const res = await asKey(wideKey.token, build);
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).toContain(FORBIDDEN_FOR_KEYS);
    });

    it('refuses /admin/* to a key', async () => {
      const res = await asKey(wideKey.token, (r) => r.get('/api/admin/users'));
      expect(res.status).toBe(403);
    });

    it('still serves a marked route to a cookie session', async () => {
      await request(server).get('/api/assets').set(ownerHeaders()).expect(200);
      // and the same route to the key, so the 403s above are the allow-list
      expect((await asKey(wideKey.token, (r) => r.get('/api/assets'))).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------
  // Management
  // ---------------------------------------------------------------------------

  describe('management', () => {
    let ownerKey: CreatedKey;
    let memberKey: CreatedKey;

    beforeAll(async () => {
      ownerKey = await issue(ownerHeaders(), { name: 'owner managed', scopes: ['asset.read'] });
      memberKey = await issue(memberHeaders(), { name: 'member managed', scopes: ['asset.read'] });
    });

    it('lists only the caller’s own keys', async () => {
      const keys = await ownKeys(memberHeaders());

      expect(keys.map((k) => k.id)).toContain(memberKey.apiKey.id);
      expect(keys.map((k) => k.id)).not.toContain(ownerKey.apiKey.id);
      expect(keys.every((k) => k.owner.id === member.userId)).toBe(true);
    });

    it('hides other members’ keys from a member without apikey.manage (404)', async () => {
      await request(server)
        .get(`/api/api-keys/${ownerKey.apiKey.id}`)
        .set(memberHeaders())
        .expect(404);
      for (const action of ['disable', 'enable', 'delete'] as const) {
        await bulk(memberHeaders(), action, [ownerKey.apiKey.id]).expect(404);
      }
      await request(server)
        .patch(`/api/api-keys/${ownerKey.apiKey.id}`)
        .set(memberHeaders())
        .send({ name: 'not yours' })
        .expect(404);
      await request(server)
        .get('/api/api-keys/workspace')
        .set(memberHeaders())
        .expect(403);

      const still = await request(server)
        .get(`/api/api-keys/${ownerKey.apiKey.id}`)
        .set(ownerHeaders())
        .expect(200);
      expect((still.body as ApiKeyView).status).toBe('active');
    });

    it('lets an apikey.manage holder list the workspace keys and disable another member’s, idempotently', async () => {
      const all = await request(server)
        .get('/api/api-keys/workspace')
        .query({ limit: 100 })
        .set(ownerHeaders())
        .expect(200);
      const allIds = (all.body as { data: ApiKeyView[] }).data.map((k) => k.id);
      expect(allIds).toEqual(expect.arrayContaining([ownerKey.apiKey.id, memberKey.apiKey.id]));

      const ofMember = await request(server)
        .get('/api/api-keys/workspace')
        .query({ memberId, limit: 100 })
        .set(ownerHeaders())
        .expect(200);
      const memberRows = (ofMember.body as { data: ApiKeyView[] }).data;
      expect(memberRows.map((k) => k.id)).toContain(memberKey.apiKey.id);
      expect(memberRows.every((k) => k.owner.id === member.userId)).toBe(true);

      const first = await bulk(ownerHeaders(), 'disable', [memberKey.apiKey.id]).expect(200);
      expect(first.body).toEqual({ count: 1 });
      const disabledView = await keyView(ownerHeaders(), memberKey.apiKey.id);
      expect(disabledView.status).toBe('disabled');
      const disabledAt = disabledView.disabledAt;
      expect(disabledAt).not.toBeNull();

      // Again: nothing changes, so nothing is counted and the first disabledAt stands
      const second = await bulk(ownerHeaders(), 'disable', [memberKey.apiKey.id]).expect(200);
      expect(second.body).toEqual({ count: 0 });
      const again = await keyView(ownerHeaders(), memberKey.apiKey.id);
      expect(again.status).toBe('disabled');
      expect(again.disabledAt).toBe(disabledAt);

      const res = await asKey(memberKey.token, (r) => r.get('/api/assets'), { ip: freshIp() });
      expect(res.status).toBe(401);
    });

    it('lets a member disable their own key', async () => {
      const own = await issue(memberHeaders(), { name: 'self disable', scopes: ['asset.read'] });
      const res = await bulk(memberHeaders(), 'disable', [own.apiKey.id]).expect(200);
      expect(res.body).toEqual({ count: 1 });
      expect((await keyView(memberHeaders(), own.apiKey.id)).status).toBe('disabled');
    });

    it('is all or nothing for a member without apikey.manage: another member’s key in the list is 404 and their own keys stay', async () => {
      const mine = await issue(memberHeaders(), { name: 'mine in a mixed list', scopes: ['asset.read'] });
      const others = await issue(ownerHeaders(), { name: 'not theirs', scopes: ['asset.read'] });

      for (const action of ['disable', 'enable', 'delete'] as const) {
        const res = await bulk(memberHeaders(), action, [mine.apiKey.id, others.apiKey.id]).expect(404);
        expect(JSON.stringify(res.body)).toContain('API key not found');
      }

      expect((await keyView(memberHeaders(), mine.apiKey.id)).status).toBe('active');
      expect((await keyView(ownerHeaders(), others.apiKey.id)).status).toBe('active');
    });

    it('lets an apikey.manage holder disable, enable and delete several keys of other members mixed with their own', async () => {
      const first = await issue(memberHeaders(), { name: 'bulk by admin 1', scopes: ['asset.read'] });
      const second = await issue(memberHeaders(), { name: 'bulk by admin 2', scopes: ['asset.read'] });
      const ownKey = await issue(ownerHeaders(), { name: 'bulk by admin own', scopes: ['asset.read'] });
      const ids = [first.apiKey.id, second.apiKey.id, ownKey.apiKey.id];

      const disabled = await bulk(ownerHeaders(), 'disable', ids).expect(200);
      expect(disabled.body).toEqual({ count: 3 });
      for (const id of ids) expect((await keyView(ownerHeaders(), id)).status).toBe('disabled');
      // The owner of two of them sees them disabled as well
      expect((await keyView(memberHeaders(), first.apiKey.id)).status).toBe('disabled');

      const enabled = await bulk(ownerHeaders(), 'enable', ids).expect(200);
      expect(enabled.body).toEqual({ count: 3 });

      const deleted = await bulk(ownerHeaders(), 'delete', ids).expect(200);
      expect(deleted.body).toEqual({ count: 3 });
      for (const id of ids) await request(server).get(`/api/api-keys/${id}`).set(ownerHeaders()).expect(404);
    });

    it('lets an apikey.manage holder enable and delete another member’s key, but not edit it', async () => {
      const theirs = await issue(memberHeaders(), { name: 'managed by admin', scopes: ['asset.read'] });
      await bulk(memberHeaders(), 'disable', [theirs.apiKey.id]).expect(200);

      const enabled = await bulk(ownerHeaders(), 'enable', [theirs.apiKey.id]).expect(200);
      expect(enabled.body).toEqual({ count: 1 });
      expect((await keyView(ownerHeaders(), theirs.apiKey.id)).status).toBe('active');

      // Editing is for the owner of the key only, whatever the caller may manage
      await request(server)
        .patch(`/api/api-keys/${theirs.apiKey.id}`)
        .set(ownerHeaders())
        .send({ name: 'renamed by admin' })
        .expect(404);
      const untouched = await request(server)
        .get(`/api/api-keys/${theirs.apiKey.id}`)
        .set(ownerHeaders())
        .expect(200);
      expect((untouched.body as ApiKeyView).name).toBe('managed by admin');

      const deleted = await bulk(ownerHeaders(), 'delete', [theirs.apiKey.id]).expect(200);
      expect(deleted.body).toEqual({ count: 1 });
      await request(server).get(`/api/api-keys/${theirs.apiKey.id}`).set(ownerHeaders()).expect(404);
      await request(server).get(`/api/api-keys/${theirs.apiKey.id}`).set(memberHeaders()).expect(404);
    });

    it('renames a disabled key without enabling it', async () => {
      const own = await issue(memberHeaders(), { name: 'to disable', scopes: ['asset.read'] });
      await bulk(memberHeaders(), 'disable', [own.apiKey.id]).expect(200);

      await request(server)
        .patch(`/api/api-keys/${own.apiKey.id}`)
        .set(memberHeaders())
        .send({ name: 'renamed while disabled' })
        .expect(200);

      const after = await request(server)
        .get(`/api/api-keys/${own.apiKey.id}`)
        .set(memberHeaders())
        .expect(200);
      expect(after.body).toMatchObject({ status: 'disabled', name: 'renamed while disabled' });
      const res = await asKey(own.token, (r) => r.get('/api/assets'), { ip: freshIp() });
      expect(res.status).toBe(401);
    });

    it('keeps a key disabled whichever of a parallel rename and disable lands last', async () => {
      for (let i = 0; i < 5; i++) {
        const own = await issue(memberHeaders(), { name: `race ${i}`, scopes: ['asset.read'] });

        await Promise.all([
          request(server)
            .patch(`/api/api-keys/${own.apiKey.id}`)
            .set(memberHeaders())
            .send({ name: `renamed ${i}`, scopes: ['asset.write'] }),
          bulk(memberHeaders(), 'disable', [own.apiKey.id]),
        ]);

        const after = await request(server)
          .get(`/api/api-keys/${own.apiKey.id}`)
          .set(memberHeaders())
          .expect(200);
        expect((after.body as ApiKeyView).status).toBe('disabled');
      }
    });

    it('refuses an unknown field when editing', async () => {
      const own = await issue(memberHeaders(), { name: 'edit typo', scopes: ['asset.read'] });

      for (const body of [
        { name: 'ok', expiresAt: '2030-01-01T00:00:00Z' },
        { name: 'ok', status: 'disabled' },
        { disabledAt: null },
      ]) {
        await request(server)
          .patch(`/api/api-keys/${own.apiKey.id}`)
          .set(memberHeaders())
          .send(body)
          .expect(400);
      }
    });

    describe('grantable scope descriptions', () => {
      interface GrantableScopesView {
        scopes: string[];
        descriptions: Record<string, string>;
        presets: { read: string[]; write: string[] };
      }

      const grantable = async (
        language?: string,
      ): Promise<GrantableScopesView> => {
        const test = request(server)
          .get('/api/api-keys/grantable-scopes')
          .set(ownerHeaders());
        if (language) test.set('Accept-Language', language);
        const res = await test.expect(200);
        return res.body as GrantableScopesView;
      };

      it('describes every scope in the language of the Accept-Language header', async () => {
        const english = await grantable();
        const vietnamese = await grantable('vi');

        expect(vietnamese.scopes).toEqual(english.scopes);
        expect(vietnamese.descriptions['asset.read']).toBe('Xem tài sản');
        expect(vietnamese.descriptions['asset.read']).not.toBe(
          english.descriptions['asset.read'],
        );
        expect(Object.keys(vietnamese.descriptions).sort()).toEqual(
          [...vietnamese.scopes].sort(),
        );
        for (const text of Object.values(vietnamese.descriptions)) {
          expect(text.trim()).not.toBe('');
          expect(text).not.toMatch(/^permissions\./);
        }
      });

      it('answers in English by default and for a language nobody ships', async () => {
        const byDefault = await grantable();
        const unknown = await grantable('xx');

        expect(byDefault.descriptions['asset.read']).toBe('View assets');
        expect(unknown.descriptions).toEqual(byDefault.descriptions);
        expect(Object.keys(byDefault.descriptions).sort()).toEqual(
          [...byDefault.scopes].sort(),
        );
        expect(byDefault.scopes.length).toBeGreaterThan(0);
      });
    });

    it('refuses every /api-keys route to an API key', async () => {
      const routes: Array<(r: ReturnType<typeof request>) => request.Test> = [
        (r) => r.get('/api/api-keys'),
        (r) => r.get('/api/api-keys/grantable-scopes'),
        (r) => r.get('/api/api-keys/workspace'),
        (r) => r.get(`/api/api-keys/${ownerKey.apiKey.id}`),
        (r) => r.patch(`/api/api-keys/${ownerKey.apiKey.id}`).send({ name: 'from a key' }),
        (r) => r.post('/api/api-keys/disable').send({ ids: [ownerKey.apiKey.id] }),
        (r) => r.post('/api/api-keys/enable').send({ ids: [ownerKey.apiKey.id] }),
        (r) => r.post('/api/api-keys/delete').send({ ids: [ownerKey.apiKey.id] }),
      ];
      for (const build of routes) {
        const res = await asKey(ownerKey.token, build);
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).toContain(FORBIDDEN_FOR_KEYS);
      }
      const still = await request(server)
        .get(`/api/api-keys/${ownerKey.apiKey.id}`)
        .set(ownerHeaders())
        .expect(200);
      expect((still.body as ApiKeyView).status).toBe('active');
    });
  });

  // ---------------------------------------------------------------------------
  // Lifecycle: disable, enable, delete, edit
  // ---------------------------------------------------------------------------

  describe('lifecycle', () => {
    let lifeOwner: TestUser;
    let lifeWorkspace: TestWorkspace;
    const lifeHeaders = () => wsHeaders(lifeOwner.cookie, lifeWorkspace.id);

    /** A bulk call for one key id, or a list of them. */
    const post = (
      headers: Record<string, string>,
      id: string | string[],
      action: 'disable' | 'enable' | 'delete',
    ) => bulk(headers, action, Array.isArray(id) ? id : [id]);
    const patch = (headers: Record<string, string>, id: string, body: object) =>
      request(server).patch(`/api/api-keys/${id}`).set(headers).send(body);
    const getKey = (headers: Record<string, string>, id: string) =>
      request(server).get(`/api/api-keys/${id}`).set(headers);
    /** The 401 body of a key that does not exist: what every refused key must look like. */
    const unknownKeyBody = async (ip: string) =>
      stableBody(
        (await asKey(unknownToken(), (r) => r.get('/api/assets'), { ip, pace: false })).body,
      );

    beforeAll(async () => {
      const ctx = await createUserWithWorkspace(server, 'apikeys-life');
      lifeOwner = ctx.user;
      lifeWorkspace = ctx.workspace;
      workspaceIds.push(lifeWorkspace.id);
      userIds.push(lifeOwner.userId);
    });

    it('refuses a disabled key with the unknown-key 401 body at its very next request, and accepts it again once enabled, again and again', async () => {
      const { apiKey, token } = await issue(lifeHeaders(), { name: 'toggle', scopes: ['asset.read'] });
      const ip = freshIp();
      const reference = await unknownKeyBody(ip);
      const call = () => asKey(token, (r) => r.get('/api/assets'), { ip });
      expect((await call()).status).toBe(200);

      for (let round = 1; round <= 2; round++) {
        const disabled = await post(lifeHeaders(), apiKey.id, 'disable').expect(200);
        expect(disabled.body).toEqual({ count: 1 });
        expect(JSON.stringify(disabled.body)).not.toContain(token);
        const disabledView = await keyView(lifeHeaders(), apiKey.id);
        expect(disabledView.status).toBe('disabled');
        expect(disabledView.disabledAt).not.toBeNull();

        const refused = await call();
        expect(refused.status).toBe(401);
        expect(stableBody(refused.body)).toEqual(reference);

        const enabled = await post(lifeHeaders(), apiKey.id, 'enable').expect(200);
        expect(enabled.body).toEqual({ count: 1 });
        expect(await keyView(lifeHeaders(), apiKey.id)).toMatchObject({ status: 'active', disabledAt: null });
        expect((await call()).status).toBe(200);
      }
    });

    it('answers 200 and changes nothing when a key is disabled or enabled twice', async () => {
      const { apiKey } = await issue(lifeHeaders(), { name: 'idempotent', scopes: ['asset.read'] });

      // Already enabled: a no-op, so it is not counted
      const enabledAlready = await post(lifeHeaders(), apiKey.id, 'enable').expect(200);
      expect(enabledAlready.body).toEqual({ count: 0 });
      expect((await keyView(lifeHeaders(), apiKey.id)).status).toBe('active');
      const first = await post(lifeHeaders(), apiKey.id, 'disable').expect(200);
      const disabledAt = (await keyView(lifeHeaders(), apiKey.id)).disabledAt;
      const second = await post(lifeHeaders(), apiKey.id, 'disable').expect(200);
      expect([first.body, second.body]).toEqual([{ count: 1 }, { count: 0 }]);
      expect((await keyView(lifeHeaders(), apiKey.id)).disabledAt).toBe(disabledAt);
      await post(lifeHeaders(), apiKey.id, 'enable').expect(200);
      const again = await post(lifeHeaders(), apiKey.id, 'enable').expect(200);
      expect(again.body).toEqual({ count: 0 });
      expect((await keyView(lifeHeaders(), apiKey.id)).status).toBe('active');
    });

    it('cannot enable an expired key (409), disabled or not, and shows it as expired', async () => {
      const expiresAt = () => new Date(Date.now() + 1_500).toISOString();
      const disabledFirst = await issue(lifeHeaders(), {
        name: 'expires disabled',
        scopes: ['asset.read'],
        expiresAt: expiresAt(),
      });
      const neverDisabled = await issue(lifeHeaders(), {
        name: 'expires enabled',
        scopes: ['asset.read'],
        expiresAt: expiresAt(),
      });
      await post(lifeHeaders(), disabledFirst.apiKey.id, 'disable').expect(200);
      await sleep(2_000);

      for (const { apiKey } of [disabledFirst, neverDisabled]) {
        const res = await post(lifeHeaders(), apiKey.id, 'enable').expect(409);
        expect(JSON.stringify(res.body)).toContain('An expired API key cannot be enabled');
        const view = await getKey(lifeHeaders(), apiKey.id).expect(200);
        // expired wins over disabled
        expect((view.body as ApiKeyView).status).toBe('expired');
      }
      const stillDisabled = await getKey(lifeHeaders(), disabledFirst.apiKey.id).expect(200);
      expect((stillDisabled.body as ApiKeyView).disabledAt).not.toBeNull();
      const res = await asKey(disabledFirst.token, (r) => r.get('/api/assets'), { ip: freshIp() });
      expect(res.status).toBe(401);
    });

    it('deletes a key for good: its token is 401, it is 404 everywhere and gone from the lists', async () => {
      const { apiKey, token } = await issue(lifeHeaders(), { name: 'to delete', scopes: ['asset.read'] });
      const ip = freshIp();
      const reference = await unknownKeyBody(ip);
      expect((await asKey(token, (r) => r.get('/api/assets'), { ip })).status).toBe(200);

      const deleted = await post(lifeHeaders(), apiKey.id, 'delete').expect(200);
      expect(deleted.body).toEqual({ count: 1 });

      const refused = await asKey(token, (r) => r.get('/api/assets'), { ip });
      expect(refused.status).toBe(401);
      expect(stableBody(refused.body)).toEqual(reference);
      await getKey(lifeHeaders(), apiKey.id).expect(404);
      await post(lifeHeaders(), apiKey.id, 'delete').expect(404);
      await post(lifeHeaders(), apiKey.id, 'disable').expect(404);
      await post(lifeHeaders(), apiKey.id, 'enable').expect(404);
      await patch(lifeHeaders(), apiKey.id, { name: 'ghost' }).expect(404);
      expect((await ownKeys(lifeHeaders())).map((k) => k.id)).not.toContain(apiKey.id);
      const workspaceList = await request(server)
        .get('/api/api-keys/workspace')
        .query({ search: apiKey.publicId })
        .set(lifeHeaders())
        .expect(200);
      expect((workspaceList.body as { total: number }).total).toBe(0);
    });

    it('deletes a disabled key too', async () => {
      const { apiKey } = await issue(lifeHeaders(), { name: 'disabled then deleted', scopes: ['asset.read'] });
      await post(lifeHeaders(), apiKey.id, 'disable').expect(200);

      await post(lifeHeaders(), apiKey.id, 'delete').expect(200);

      await getKey(lifeHeaders(), apiKey.id).expect(404);
    });

    it('refuses a malformed id before touching anything', async () => {
      await post(lifeHeaders(), 'not-a-uuid', 'delete').expect(400);
      await post(lifeHeaders(), 'not-a-uuid', 'disable').expect(400);
      await post(lifeHeaders(), 'not-a-uuid', 'enable').expect(400);
      await patch(lifeHeaders(), 'not-a-uuid', { name: 'x' }).expect(400);
    });

    it('has no per-id lifecycle routes any more: they are 404, and nothing changes', async () => {
      const { apiKey } = await issue(lifeHeaders(), { name: 'old routes', scopes: ['asset.read'] });

      await request(server).post(`/api/api-keys/${apiKey.id}/disable`).set(lifeHeaders()).expect(404);
      await request(server).post(`/api/api-keys/${apiKey.id}/enable`).set(lifeHeaders()).expect(404);
      await request(server).delete(`/api/api-keys/${apiKey.id}`).set(lifeHeaders()).expect(404);

      expect((await keyView(lifeHeaders(), apiKey.id)).status).toBe('active');
    });

    describe('bulk calls', () => {
      const issueMany = async (headers: Record<string, string>, count: number, prefix: string) => {
        const keys: CreatedKey[] = [];
        for (let i = 1; i <= count; i++) {
          keys.push(await issue(headers, { name: `${prefix} ${i}`, scopes: ['asset.read'] }));
        }
        return keys;
      };
      const idsOfKeys = (keys: CreatedKey[]) => keys.map((key) => key.apiKey.id);
      const statuses = async (headers: Record<string, string>, ids: string[]) =>
        Promise.all(ids.map(async (id) => (await keyView(headers, id)).status));
      const randomUuid = () => '00000000-0000-4000-8000-' + randomBytes(6).toString('hex');

      it('disables, enables and deletes several keys in one call, counting what changed', async () => {
        const keys = await issueMany(lifeHeaders(), 3, 'bulk');
        const ids = idsOfKeys(keys);

        const disabled = await post(lifeHeaders(), ids, 'disable').expect(200);
        expect(disabled.body).toEqual({ count: 3 });
        expect(await statuses(lifeHeaders(), ids)).toEqual(['disabled', 'disabled', 'disabled']);

        // One of them is enabled already after this call: only two change
        await post(lifeHeaders(), ids[0], 'enable').expect(200);
        const enabled = await post(lifeHeaders(), ids, 'enable').expect(200);
        expect(enabled.body).toEqual({ count: 2 });
        expect(await statuses(lifeHeaders(), ids)).toEqual(['active', 'active', 'active']);

        const repeated = await post(lifeHeaders(), ids, 'enable').expect(200);
        expect(repeated.body).toEqual({ count: 0 });

        const deleted = await post(lifeHeaders(), ids, 'delete').expect(200);
        expect(deleted.body).toEqual({ count: 3 });
        for (const id of ids) await getKey(lifeHeaders(), id).expect(404);
        // Deleting what is gone is a 404 for the whole call
        await post(lifeHeaders(), ids, 'delete').expect(404);
      });

      it('turns every key of the call off for real: each token is 401 at its next request', async () => {
        const keys = await issueMany(lifeHeaders(), 2, 'effective');
        const ip = freshIp();
        for (const { token } of keys) {
          expect((await asKey(token, (r) => r.get('/api/assets'), { ip })).status).toBe(200);
        }

        await post(lifeHeaders(), idsOfKeys(keys), 'disable').expect(200);

        for (const { token } of keys) {
          expect((await asKey(token, (r) => r.get('/api/assets'), { ip })).status).toBe(401);
        }
      });

      it('is all or nothing: one unknown id is 404 and no key of the call changes', async () => {
        const keys = await issueMany(lifeHeaders(), 2, 'atomic unknown');
        const ids = idsOfKeys(keys);

        for (const action of ['disable', 'enable', 'delete'] as const) {
          const res = await post(lifeHeaders(), [...ids, randomUuid()], action).expect(404);
          expect(JSON.stringify(res.body)).toContain('API key not found');
        }

        expect(await statuses(lifeHeaders(), ids)).toEqual(['active', 'active']);
      });

      it('is all or nothing: a key of another workspace in the call is 404 and nothing changes', async () => {
        const mine = await issueMany(lifeHeaders(), 1, 'atomic foreign');
        const foreign = await issue(ownerHeaders(), { name: 'other workspace', scopes: ['asset.read'] });

        await post(lifeHeaders(), [mine[0].apiKey.id, foreign.apiKey.id], 'disable').expect(404);
        await post(lifeHeaders(), [mine[0].apiKey.id, foreign.apiKey.id], 'delete').expect(404);

        expect((await keyView(lifeHeaders(), mine[0].apiKey.id)).status).toBe('active');
        expect((await keyView(ownerHeaders(), foreign.apiKey.id)).status).toBe('active');
      });

      it('is all or nothing: one expired key makes enabling 409 for the whole call, and no key is enabled', async () => {
        const [fine] = await issueMany(lifeHeaders(), 1, 'fine');
        const dying = await issue(lifeHeaders(), {
          name: 'dying',
          scopes: ['asset.read'],
          expiresAt: new Date(Date.now() + 1_500).toISOString(),
        });
        await post(lifeHeaders(), [fine.apiKey.id, dying.apiKey.id], 'disable').expect(200);
        await sleep(2_000);

        const res = await post(lifeHeaders(), [fine.apiKey.id, dying.apiKey.id], 'enable').expect(409);

        expect(JSON.stringify(res.body)).toContain('An expired API key cannot be enabled');
        expect(await statuses(lifeHeaders(), [fine.apiKey.id, dying.apiKey.id])).toEqual([
          'disabled',
          'expired',
        ]);
        // Disabling an expired key is allowed, and it stays expired
        const again = await post(lifeHeaders(), dying.apiKey.id, 'disable').expect(200);
        expect(again.body).toEqual({ count: 0 });
        expect((await keyView(lifeHeaders(), dying.apiKey.id)).status).toBe('expired');
        // Enabling the fine key alone works
        await post(lifeHeaders(), fine.apiKey.id, 'enable').expect(200);
        expect((await keyView(lifeHeaders(), fine.apiKey.id)).status).toBe('active');
      });

      it('disables an expired key that was never disabled: it gets disabledAt and stays expired', async () => {
        const dying = await issue(lifeHeaders(), {
          name: 'expired then disabled',
          scopes: ['asset.read'],
          expiresAt: new Date(Date.now() + 1_000).toISOString(),
        });
        await sleep(1_500);

        const res = await post(lifeHeaders(), dying.apiKey.id, 'disable').expect(200);

        expect(res.body).toEqual({ count: 1 });
        expect(await keyView(lifeHeaders(), dying.apiKey.id)).toMatchObject({ status: 'expired' });
        expect((await keyView(lifeHeaders(), dying.apiKey.id)).disabledAt).not.toBeNull();
      });

      it('refuses an empty, duplicated, malformed or oversized list of ids (400) and an unknown field', async () => {
        const [key] = await issueMany(lifeHeaders(), 1, 'validation');
        const id = key.apiKey.id;
        const bodies: unknown[] = [
          {},
          { ids: [] },
          { ids: id },
          { ids: [id, id] },
          { ids: [id, id.toUpperCase()] },
          { ids: [id, 'not-a-uuid'] },
          { ids: [id, 42] },
          { ids: [id, null] },
          { ids: Array.from({ length: 101 }, () => randomUuid()) },
          { ids: [id], extra: true },
          { id },
        ];
        for (const action of ['disable', 'enable', 'delete']) {
          for (const body of bodies) {
            await request(server)
              .post(`/api/api-keys/${action}`)
              .set(lifeHeaders())
              .send(body as object)
              .expect(400);
          }
        }
        expect((await keyView(lifeHeaders(), id)).status).toBe('active');
      });

      it('accepts 100 ids', async () => {
        const [key] = await issueMany(lifeHeaders(), 1, 'hundred');
        const ids = [key.apiKey.id, ...Array.from({ length: 99 }, () => randomUuid())];

        // 99 of them do not exist: the list itself was valid, the call is 404, nothing changed
        await post(lifeHeaders(), ids, 'disable').expect(404);
        expect((await keyView(lifeHeaders(), key.apiKey.id)).status).toBe('active');
      });
    });

    describe('editing the scopes', () => {
      /** An invalid body: an authorised write stops at validation (400), an unauthorised one is 403. */
      const probeWrite = (token: string) =>
        asKey(token, (r) => r.post('/api/assets/url/discover').send({}));

      it('narrows and widens the key on the very next request, never beyond the owner', async () => {
        const { apiKey, token } = await issue(lifeHeaders(), { name: 'scope edit', scopes: ['asset.read'] });
        expect((await probeWrite(token)).status).toBe(403);

        const widened = await patch(lifeHeaders(), apiKey.id, { scopes: ['asset.write'] }).expect(200);
        expect(widened.body).toMatchObject({
          id: apiKey.id,
          scopes: ['asset.write'],
          effectiveScopes: ['asset.write'],
          isDegraded: false,
          status: 'active',
        });
        expect((await probeWrite(token)).status).toBe(400);

        const narrowed = await patch(lifeHeaders(), apiKey.id, { scopes: ['asset.read'] }).expect(200);
        expect((narrowed.body as ApiKeyView).scopes).toEqual(['asset.read']);
        expect((await probeWrite(token)).status).toBe(403);
        expect((await asKey(token, (r) => r.get('/api/assets'))).status).toBe(200);

        // A route the key never had a scope for stays closed
        expect((await asKey(token, (r) => r.get('/api/targets'))).status).toBe(403);
      });

      it('takes a preset instead of a list, expanded against the owner now, and changes name and scopes together', async () => {
        const { apiKey } = await issue(memberHeaders(), { name: 'preset edit', scopes: ['asset.write'] });

        try {
          const read = await patch(memberHeaders(), apiKey.id, { preset: 'read' }).expect(200);
          expect([...(read.body as ApiKeyView).scopes].sort()).toEqual(['asset.read', 'target.read']);
          expect((read.body as ApiKeyView).permissionType).toBe('read');

          const both = await patch(memberHeaders(), apiKey.id, {
            name: '  renamed and widened  ',
            preset: 'write',
          }).expect(200);
          expect(both.body).toMatchObject({
            name: 'renamed and widened',
            scopes: ['asset.write', 'target.read'],
            permissionType: 'all',
          });
        } finally {
          await bulk(memberHeaders(), 'delete', [apiKey.id]);
        }
      });

      it('refuses scopes the owner does not hold now, forbidden scopes and an empty list (400), leaving the key as it was', async () => {
        const { apiKey } = await issue(memberHeaders(), { name: 'bounded edit', scopes: ['asset.read'] });

        try {
          const beyond = await patch(memberHeaders(), apiKey.id, { scopes: ['target.write'] }).expect(400);
          expect(JSON.stringify(beyond.body)).toContain('exceed your permissions');
          for (const scopes of [['apikey.write'], ['*'], ['ghost.read'], [], ['asset.read', 'asset.read']]) {
            await patch(memberHeaders(), apiKey.id, { name: 'never applied', scopes }).expect(400);
          }
          await patch(memberHeaders(), apiKey.id, { preset: 'read', scopes: ['asset.read'] }).expect(400);
          await patch(memberHeaders(), apiKey.id, {}).expect(400);
          await patch(memberHeaders(), apiKey.id, { preset: 'all' }).expect(400);

          const after = await getKey(memberHeaders(), apiKey.id).expect(200);
          expect(after.body).toMatchObject({ name: 'bounded edit', scopes: ['asset.read'] });
        } finally {
          await bulk(memberHeaders(), 'delete', [apiKey.id]);
        }
      });

      it('is bounded by the owner’s CURRENT permissions, not those at issue time', async () => {
        const { apiKey } = await issue(memberHeaders(), { name: 'demoted edit', scopes: ['asset.write'] });

        try {
          await setGroupPermissions(memberGroupId, ['asset.read', 'target.read', 'apikey.write']);

          await patch(memberHeaders(), apiKey.id, { scopes: ['asset.write'] }).expect(400);
          const narrowed = await patch(memberHeaders(), apiKey.id, { scopes: ['asset.read'] }).expect(200);
          expect(narrowed.body).toMatchObject({ scopes: ['asset.read'], isDegraded: false });
        } finally {
          await setGroupPermissions(memberGroupId, MEMBER_GROUP);
          await bulk(memberHeaders(), 'delete', [apiKey.id]);
        }
      });

      it('edits a disabled key without enabling it', async () => {
        const { apiKey, token } = await issue(lifeHeaders(), { name: 'disabled edit', scopes: ['asset.read'] });
        await post(lifeHeaders(), apiKey.id, 'disable').expect(200);

        const res = await patch(lifeHeaders(), apiKey.id, { scopes: ['asset.write'] }).expect(200);

        expect(res.body).toMatchObject({ status: 'disabled', scopes: ['asset.write'] });
        expect((await asKey(token, (r) => r.get('/api/assets'), { ip: freshIp() })).status).toBe(401);
      });
    });

    describe('what a key can never do', () => {
      it('cannot disable, enable, edit or delete any key, its own included (403)', async () => {
        const target = await issue(lifeHeaders(), { name: 'target', scopes: ['asset.read'] });
        const actor = await issue(lifeHeaders(), { name: 'actor', preset: 'write' });
        const routes: Array<(r: ReturnType<typeof request>) => request.Test> = [
          (r) => r.patch(`/api/api-keys/${target.apiKey.id}`).send({ name: 'by a key' }),
          (r) => r.post('/api/api-keys/disable').send({ ids: [target.apiKey.id] }),
          (r) => r.post('/api/api-keys/enable').send({ ids: [target.apiKey.id] }),
          (r) => r.post('/api/api-keys/delete').send({ ids: [target.apiKey.id] }),
          (r) => r.post('/api/api-keys/disable').send({ ids: [actor.apiKey.id] }),
          (r) => r.post('/api/api-keys/delete').send({ ids: [actor.apiKey.id, target.apiKey.id] }),
          (r) => r.patch(`/api/api-keys/${actor.apiKey.id}`).send({ preset: 'write' }),
        ];
        for (const build of routes) {
          const res = await asKey(actor.token, build);
          expect(res.status).toBe(403);
          expect(JSON.stringify(res.body)).toContain(FORBIDDEN_FOR_KEYS);
        }
        const unchanged = await ownKeys(lifeHeaders());
        for (const { apiKey } of [target, actor]) {
          expect(unchanged.find((k) => k.id === apiKey.id)).toMatchObject({
            status: 'active',
            name: apiKey.name,
            scopes: apiKey.scopes,
          });
        }
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Workspace list filters
  // ---------------------------------------------------------------------------

  describe('workspace list filters', () => {
    interface WorkspacePage {
      data: ApiKeyView[];
      total: number;
      page: number;
      limit: number;
      pageCount: number;
    }

    /** Every key name of this scenario carries the tag, so other suites' keys never match. */
    const tag = `flt${Date.now().toString(36)}`;
    let filterOwner: TestUser;
    let filterWorkspace: TestWorkspace;
    let filterMemberId: string;
    let deploy: CreatedKey;
    let staging: CreatedKey;
    let nightly: CreatedKey;
    let percent: CreatedKey;

    const filterOwnerHeaders = () => wsHeaders(filterOwner.cookie, filterWorkspace.id);

    const workspaceKeys = async (query: Record<string, string | number>) => {
      const res = await request(server)
        .get('/api/api-keys/workspace')
        .query({ limit: 100, ...query })
        .set(filterOwnerHeaders())
        .expect(200);
      return res.body as WorkspacePage;
    };
    const idsOf = (page: WorkspacePage) => page.data.map((k) => k.id).sort();
    const sorted = (...keys: CreatedKey[]) => keys.map((k) => k.apiKey.id).sort();

    beforeAll(async () => {
      const ctx = await createUserWithWorkspace(server, 'apikeys-filter');
      filterOwner = ctx.user;
      filterWorkspace = ctx.workspace;
      workspaceIds.push(filterWorkspace.id);
      userIds.push(filterOwner.userId);

      const filterMember = await createUser(server, { name: 'E2E filter member' });
      userIds.push(filterMember.userId);
      const groupId = await createGroup(filterWorkspace, filterOwner, 'e2e-filter-member', [
        'asset.read',
        'apikey.write',
      ]);
      filterMemberId = await addMember(filterMember, filterWorkspace, filterOwner, [groupId]);

      deploy = await issue(filterOwnerHeaders(), { name: `${tag} Deploy`, scopes: ['asset.read'] });
      staging = await issue(filterOwnerHeaders(), {
        name: `${tag}-staging`,
        scopes: ['asset.read'],
        expiresAt: new Date(Date.now() + 2_000).toISOString(),
      });
      percent = await issue(filterOwnerHeaders(), {
        name: `${tag} 100% sure`,
        scopes: ['asset.read'],
      });
      nightly = await issue(wsHeaders(filterMember.cookie, filterWorkspace.id), {
        name: `${tag} Nightly`,
        scopes: ['asset.read'],
      });
      await bulk(filterOwnerHeaders(), 'disable', [nightly.apiKey.id]).expect(200);
      // staging expires while the others are being set up
      await sleep(2_500);
    });

    it('finds keys by part of the name, ignoring case, and total follows the filter', async () => {
      const one = await workspaceKeys({ search: `${tag} deploy`.toUpperCase() });
      expect(idsOf(one)).toEqual(sorted(deploy));
      expect(one).toMatchObject({ total: 1, pageCount: 1, page: 1 });

      const all = await workspaceKeys({ search: tag, limit: 2 });
      expect(all).toMatchObject({ total: 4, pageCount: 2, limit: 2 });
      expect(all.data).toHaveLength(2);
      const second = await workspaceKeys({ search: tag, limit: 2, page: 2 });
      expect(second.data).toHaveLength(2);
      expect(new Set([...idsOf(all), ...idsOf(second)]).size).toBe(4);
    });

    it('finds a key by the start of its public id, in any letter case', async () => {
      const prefix = deploy.apiKey.publicId.slice(0, 8);

      for (const search of [prefix, prefix.toLowerCase(), prefix.toUpperCase()]) {
        const page = await workspaceKeys({ search });
        expect(idsOf(page)).toContain(deploy.apiKey.id);
        for (const row of page.data) {
          const haystack = `${row.name} ${row.publicId}`.toLowerCase();
          expect(haystack).toContain(search.toLowerCase());
        }
      }
    });

    it('treats a trimmed search as typed and an empty one as no filter', async () => {
      const padded = await workspaceKeys({ search: `  ${tag} deploy  ` });
      expect(idsOf(padded)).toEqual(sorted(deploy));

      const empty = await workspaceKeys({ search: '' });
      expect(empty.total).toBeGreaterThanOrEqual(4);
      expect(idsOf(empty)).toEqual(expect.arrayContaining(sorted(deploy, staging, nightly, percent)));
    });

    it('takes % and _ in the search literally', async () => {
      const wildcard = await workspaceKeys({ search: `${tag}%sure` });
      expect(wildcard).toMatchObject({ total: 0, data: [] });

      const literal = await workspaceKeys({ search: `${tag} 100%` });
      expect(idsOf(literal)).toEqual(sorted(percent));

      const lone = await workspaceKeys({ search: '%' });
      expect(idsOf(lone)).toEqual(sorted(percent));

      const underscore = await workspaceKeys({ search: `${tag}_staging` });
      expect(underscore.total).toBe(0);
    });

    it('lists only the keys in the asked status, judged now', async () => {
      const disabled = await workspaceKeys({ search: tag, status: 'disabled' });
      expect(idsOf(disabled)).toEqual(sorted(nightly));
      expect(disabled.data.every((k) => k.status === 'disabled')).toBe(true);
      expect(disabled.data[0].disabledAt).not.toBeNull();

      const active = await workspaceKeys({ search: tag, status: 'active' });
      expect(idsOf(active)).toEqual(sorted(deploy, percent));
      expect(active.total).toBe(2);

      const expired = await workspaceKeys({ search: tag, status: 'expired' });
      expect(idsOf(expired)).toEqual(sorted(staging));
      expect(expired.data[0].status).toBe('expired');
    });

    it('keeps an expired key expired once it is disabled: expired wins', async () => {
      const own = await issue(filterOwnerHeaders(), {
        name: `${tag} short lived`,
        scopes: ['asset.read'],
        expiresAt: new Date(Date.now() + 1_000).toISOString(),
      });
      await sleep(1_500);
      const expiredBefore = await workspaceKeys({ search: `${tag} short`, status: 'expired' });
      expect(idsOf(expiredBefore)).toEqual(sorted(own));

      await bulk(filterOwnerHeaders(), 'disable', [own.apiKey.id]).expect(200);

      const expiredAfter = await workspaceKeys({ search: `${tag} short`, status: 'expired' });
      const disabledAfter = await workspaceKeys({ search: `${tag} short`, status: 'disabled' });
      expect(idsOf(expiredAfter)).toEqual(sorted(own));
      expect(disabledAfter.total).toBe(0);
    });

    it('combines search, status and member', async () => {
      const ofMember = await workspaceKeys({ search: tag, memberId: filterMemberId });
      expect(idsOf(ofMember)).toEqual(sorted(nightly));

      const memberDisabled = await workspaceKeys({
        search: tag,
        memberId: filterMemberId,
        status: 'disabled',
      });
      expect(idsOf(memberDisabled)).toEqual(sorted(nightly));

      const memberActive = await workspaceKeys({
        search: tag,
        memberId: filterMemberId,
        status: 'active',
      });
      expect(memberActive).toMatchObject({ total: 0, data: [] });

      const noMatch = await workspaceKeys({
        search: `${tag} deploy`,
        memberId: filterMemberId,
      });
      expect(noMatch.total).toBe(0);
    });

    it('refuses a status that does not exist, revoked included, and a search over 100 characters', async () => {
      for (const status of ['bogus', 'revoked']) {
        await request(server)
          .get('/api/api-keys/workspace')
          .query({ status })
          .set(filterOwnerHeaders())
          .expect(400);
      }
      await request(server)
        .get('/api/api-keys/workspace')
        .query({ search: 'x'.repeat(101) })
        .set(filterOwnerHeaders())
        .expect(400);
      await request(server)
        .get('/api/api-keys/workspace')
        .query({ search: 'x'.repeat(100) })
        .set(filterOwnerHeaders())
        .expect(200);
    });

    it('still answers 403 to a member without apikey.manage, filters or not', async () => {
      await request(server)
        .get('/api/api-keys/workspace')
        .query({ search: 'deploy', status: 'active' })
        .set(memberHeaders())
        .expect(403);
    });
  });

  // ---------------------------------------------------------------------------
  // MCP
  // ---------------------------------------------------------------------------

  describe('MCP', () => {
    let sse: SseStream | undefined;

    afterEach(() => {
      sse?.close();
      sse = undefined;
    });

    /** Opens an MCP session for `token` and returns its session id. */
    const openSession = async (token: string): Promise<string> => {
      await paced(token);
      sse = await SseStream.open(`${baseUrl}/api/mcp`, {
        'x-oasm-api-key': token,
        'X-Forwarded-For': suiteIp,
        Accept: 'text/event-stream',
      });
      lastKeyUse.set(token, Date.now());
      const endpoint = await sse.next((e) => e.event === 'endpoint');
      const sessionId = new URL(endpoint.data, baseUrl).searchParams.get('sessionId');
      if (!sessionId) throw new Error(`No session id in ${endpoint.data}`);
      return sessionId;
    };

    const post = (token: string, sessionId: string, message: Record<string, unknown>) =>
      asKey(token, (r) =>
        r.post('/api/mcp/message').query({ sessionId }).send({ jsonrpc: '2.0', ...message }),
      );

    const rpcResult = async (id: number) => {
      const event = await sse!.next((e) => {
        if (e.event !== 'message') return false;
        return (JSON.parse(e.data) as { id?: number }).id === id;
      });
      return JSON.parse(event.data) as {
        result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
        error?: unknown;
      };
    };

    it('does not execute a tool needing a permission the key lacks', async () => {
      const { token } = await issue(ownerHeaders(), { name: 'mcp reader', scopes: ['asset.read'] });
      const sessionId = await openSession(token);

      const init = await post(token, sessionId, {
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'oasm-e2e', version: '1.0.0' },
        },
      });
      expect(init.status).toBe(202);
      expect((await rpcResult(1)).result).toBeDefined();

      const initialized = await post(token, sessionId, { method: 'notifications/initialized' });
      expect(initialized.status).toBe(202);

      const call = await post(token, sessionId, {
        id: 2,
        method: 'tools/call',
        params: { name: 'list_projects', arguments: {} },
      });
      expect(call.status).toBe(202);

      const reply = await rpcResult(2);
      const text = reply.result?.content?.map((c) => c.text).join('\n') ?? '';
      expect(text).toContain('Not executed');
      expect(text).toContain('project.read');
    });

    it('does not throttle an MCP client that sends its handshake back to back', async () => {
      const { token } = await issue(ownerHeaders(), { name: 'mcp burst', scopes: ['asset.read'] });
      const sessionId = await openSession(token);

      // Unspaced on purpose: a real client sends all three inside one second
      const statuses: number[] = [];
      const send = async (message: Record<string, unknown>) => {
        const res = await asKey(
          token,
          (r) =>
            r.post('/api/mcp/message').query({ sessionId }).send({ jsonrpc: '2.0', ...message }),
          { pace: false },
        );
        statuses.push(res.status);
      };
      await send({
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'oasm-e2e', version: '1.0.0' },
        },
      });
      await send({ method: 'notifications/initialized' });
      await send({ id: 2, method: 'tools/list' });

      expect(statuses).toEqual([202, 202, 202]);
      expect((await rpcResult(2)).result).toBeDefined();
    });

    it('refuses a message posted to another key’s session (403)', async () => {
      const opener = await issue(ownerHeaders(), { name: 'mcp opener', scopes: ['asset.read'] });
      const intruder = await issue(ownerHeaders(), { name: 'mcp intruder', scopes: ['asset.read'] });
      const sessionId = await openSession(opener.token);

      const res = await post(intruder.token, sessionId, {
        id: 1,
        method: 'tools/list',
      });
      expect(res.status).toBe(403);
    });

    it('caps a key at 3 sessions: a 4th replaces its least recently used one', async () => {
      const { token } = await issue(ownerHeaders(), { name: 'mcp cap', scopes: ['asset.read'] });
      const streams: SseStream[] = [];
      const sessionIds: string[] = [];
      try {
        for (let i = 0; i < 4; i++) {
          await paced(token);
          const stream = await SseStream.open(`${baseUrl}/api/mcp`, {
            'x-oasm-api-key': token,
            'X-Forwarded-For': suiteIp,
            Accept: 'text/event-stream',
          });
          lastKeyUse.set(token, Date.now());
          streams.push(stream);
          const endpoint = await stream.next((e) => e.event === 'endpoint');
          const id = new URL(endpoint.data, baseUrl).searchParams.get('sessionId');
          if (!id) throw new Error(`No session id in ${endpoint.data}`);
          sessionIds.push(id);
        }

        const message = { id: 1, method: 'tools/list' };
        const evicted = await post(token, sessionIds[0], message);
        const kept = await post(token, sessionIds[3], message);

        expect(evicted.status).toBe(404);
        expect(kept.status).toBe(202);
      } finally {
        streams.forEach((stream) => stream.close());
      }
    });

    it('refuses a cookie session on /mcp (401)', async () => {
      await request(server).get('/api/mcp').set(ownerHeaders()).expect(401);
      await request(server)
        .post('/api/mcp/message')
        .query({ sessionId: 'whatever' })
        .set(ownerHeaders())
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(401);
    });
  });
});

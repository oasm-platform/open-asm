import { Logger } from '@nestjs/common';
import { createServer } from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { inspect } from 'util';
import { gzipSync } from 'zlib';
import { ControlPlaneMode } from './control-plane-mode';
import {
  ControlPlaneClient,
  ControlPlaneResponseError,
  ControlPlaneUnavailableError,
} from './control-plane.client';

const SECRET = 'super-secret-'.padEnd(40, 'x');
const WORKSPACE_ID = '0b9a4c3e-6f0a-4a0e-9d0c-1f2e3d4c5b6a';
const ANCHOR = '2027-01-15T14:30:00.000Z';
const MAX_BYTES = 64 * 1024;

const ENTITLEMENTS = {
  limits: { monthlyCredits: 50_000 },
  features: { pdfReport: true },
};

const PLAN = {
  workspaceId: WORKSPACE_ID,
  planCode: 'pro',
  periodAnchor: ANCHOR,
  version: 1042,
  current: ENTITLEMENTS,
  nextPlanCode: null,
  next: null,
  nextEffectiveAt: null,
  revokePlanCreditsIssuedBefore: null,
  subscription: {
    source: 'provider',
    status: 'active',
    cancelAtPeriodEnd: false,
    currentPeriodEnd: '2027-02-15T14:30:00.000Z',
  },
};

const DEFAULT_PLAN = {
  planCode: 'free',
  planVersionNo: 1,
  entitlements: { limits: { monthlyCredits: 1_000 }, features: {} },
};

interface Received {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type Handler = (res: ServerResponse, req: IncomingMessage) => void;

const listen = async () => {
  const received: Received[] = [];
  let handler: Handler = (res) => {
    res.writeHead(500).end();
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      handler(res, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    respond: (next: Handler) => {
      handler = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

const json =
  (status: number, body: unknown): Handler =>
  (res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

/** A valid plan padded with an unknown field up to exactly `size` bytes. */
const planOfSize = (size: number) => {
  const empty = JSON.stringify({ ...PLAN, padding: '' }).length;
  return JSON.stringify({ ...PLAN, padding: 'x'.repeat(size - empty) });
};

const failureOf = (call: Promise<unknown>): Promise<Error> =>
  call.then(
    () => {
      throw new Error('The call did not fail');
    },
    (error: Error) => error,
  );

describe('ControlPlaneClient', () => {
  let server: Awaited<ReturnType<typeof listen>>;
  let client: ControlPlaneClient;

  beforeAll(async () => {
    server = await listen();
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(() => {
    server.received.length = 0;
    client = new ControlPlaneClient(
      new ControlPlaneMode(true, `${server.url}/api`, SECRET),
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('calls', () => {
    it('registers a workspace with its owner and period anchor', async () => {
      server.respond(json(200, PLAN));

      const plan = await client.registerWorkspace(WORKSPACE_ID, {
        ownerUserId: 'user-1',
        periodAnchor: new Date(ANCHOR),
      });

      const [request] = server.received;
      expect(request.method).toBe('PUT');
      expect(request.url).toBe(`/api/v1/workspaces/${WORKSPACE_ID}`);
      expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(request.headers['content-type']).toBe('application/json');
      expect(JSON.parse(request.body)).toEqual({
        ownerUserId: 'user-1',
        periodAnchor: ANCHOR,
      });
      expect(plan).toEqual({
        ...PLAN,
        periodAnchor: new Date(ANCHOR),
        subscription: {
          ...PLAN.subscription,
          currentPeriodEnd: new Date('2027-02-15T14:30:00.000Z'),
        },
      });
    });

    it('reads the plan of a workspace', async () => {
      server.respond(json(200, PLAN));

      const plan = await client.getWorkspacePlan(WORKSPACE_ID);

      expect(server.received[0].method).toBe('GET');
      expect(server.received[0].url).toBe(
        `/api/v1/workspaces/${WORKSPACE_ID}/plan`,
      );
      expect(server.received[0].headers.authorization).toBe(
        `Bearer ${SECRET}`,
      );
      expect(plan?.version).toBe(1042);
    });

    it('asks for a fresh plan on refresh', async () => {
      server.respond(json(200, PLAN));

      await client.getWorkspacePlan(WORKSPACE_ID, { refresh: true });

      expect(server.received[0].url).toBe(
        `/api/v1/workspaces/${WORKSPACE_ID}/plan?refresh=true`,
      );
    });

    it('answers null for a workspace the control plane does not know', async () => {
      server.respond(json(404, { message: 'Not Found' }));

      await expect(client.getWorkspacePlan(WORKSPACE_ID)).resolves.toBeNull();
    });

    it('turns every date of a scheduled change into a Date', async () => {
      server.respond(
        json(200, {
          ...PLAN,
          nextPlanCode: 'free',
          next: DEFAULT_PLAN.entitlements,
          nextEffectiveAt: '2027-02-15T14:30:00.000Z',
          revokePlanCreditsIssuedBefore: ANCHOR,
          subscription: null,
        }),
      );

      await expect(
        client.getWorkspacePlan(WORKSPACE_ID),
      ).resolves.toMatchObject({
        next: DEFAULT_PLAN.entitlements,
        nextEffectiveAt: new Date('2027-02-15T14:30:00.000Z'),
        revokePlanCreditsIssuedBefore: new Date(ANCHOR),
        subscription: null,
      });
    });

    it('lists plan changes from a cursor', async () => {
      const changes = { workspaceIds: [WORKSPACE_ID], nextCursor: '43' };
      server.respond(json(200, changes));

      await expect(client.listPlanChanges('4&2', 100)).resolves.toEqual(changes);
      await client.listPlanChanges(null, 100);

      expect(server.received[0].method).toBe('GET');
      expect(server.received[0].url).toBe(
        '/api/v1/plan-changes?limit=100&cursor=4%262',
      );
      expect(server.received[1].url).toBe('/api/v1/plan-changes?limit=100');
    });

    it.each([
      ['done', 204],
      ['already gone', 404],
    ])('deletes a workspace: %s', async (_case, status) => {
      server.respond((res) => {
        res.writeHead(status).end();
      });

      await expect(
        client.deleteWorkspace(WORKSPACE_ID),
      ).resolves.toBeUndefined();
      expect(server.received[0].method).toBe('DELETE');
      expect(server.received[0].url).toBe(
        `/api/v1/workspaces/${WORKSPACE_ID}`,
      );
    });

    it('reads the default plan', async () => {
      server.respond(json(200, DEFAULT_PLAN));

      await expect(client.getDefaultPlan()).resolves.toEqual(DEFAULT_PLAN);
      expect(server.received[0].method).toBe('GET');
      expect(server.received[0].url).toBe('/api/v1/default-plan');
    });

    it('encodes path segments', async () => {
      server.respond(json(404, {}));

      await client.getWorkspacePlan('../x?a=1#b');

      expect(server.received[0].url).toBe(
        '/api/v1/workspaces/..%2Fx%3Fa%3D1%23b/plan',
      );
    });

    it.each(['', '.', '..'])(
      'refuses the path segment "%s" without calling',
      async (id) => {
        await expect(client.deleteWorkspace(id)).rejects.toThrow(
          'Invalid workspace id',
        );
        expect(server.received).toHaveLength(0);
      },
    );
  });

  describe('payload', () => {
    const plan = (patch: Record<string, unknown>) => ({ ...PLAN, ...patch });
    const limits = (value: Record<string, unknown>) =>
      plan({ current: { limits: value, features: {} } });

    it.each([0, 1_000_000_000])('accepts %d monthly credits', async (value) => {
      server.respond(json(200, limits({ monthlyCredits: value })));

      await expect(
        client.getWorkspacePlan(WORKSPACE_ID),
      ).resolves.toMatchObject({
        current: { limits: { monthlyCredits: value } },
      });
    });

    it('drops unknown fields but keeps unknown limits and features', async () => {
      server.respond(
        json(
          200,
          plan({
            extra: 'dropped',
            current: {
              limits: { monthlyCredits: 1, futureLimit: 7 },
              features: { futureFeature: false },
              extra: 'dropped',
            },
            subscription: { ...PLAN.subscription, extra: 'dropped' },
          }),
        ),
      );

      const answer = await client.getWorkspacePlan(WORKSPACE_ID);

      expect(answer).not.toHaveProperty('extra');
      expect(answer?.current).toEqual({
        limits: { monthlyCredits: 1, futureLimit: 7 },
        features: { futureFeature: false },
      });
      expect(answer?.subscription).not.toHaveProperty('extra');
    });

    it.each<[string, unknown]>([
      ['is not JSON', '<html>'],
      ['is empty', ''],
      ['is null', 'null'],
      ['has negative credits', limits({ monthlyCredits: -1 })],
      ['has fractional credits', limits({ monthlyCredits: 1.5 })],
      ['has too many credits', limits({ monthlyCredits: 1_000_000_001 })],
      ['has credits as text', limits({ monthlyCredits: '100' })],
      ['has no monthly credits', limits({})],
      ['has a negative limit', limits({ monthlyCredits: 1, seats: -1 })],
      ['has a fractional limit', limits({ monthlyCredits: 1, seats: 0.5 })],
      [
        'has a feature that is not a boolean',
        plan({
          current: {
            limits: { monthlyCredits: 1 },
            features: { pdfReport: 'yes' },
          },
        }),
      ],
      ['has a date that is not ISO', plan({ periodAnchor: '15/01/2027' })],
      ['has an impossible date', plan({ periodAnchor: '2027-02-30T00:00:00Z' })],
      ['has a numeric date', plan({ periodAnchor: 1 })],
      ['has a year Postgres cannot store', plan({ periodAnchor: '0000-01-01T00:00:00Z' })],
      ['has a date before 1970', plan({ periodAnchor: '1969-12-31T23:59:59Z' })],
      [
        'has a change too far ahead to store',
        plan({ next: ENTITLEMENTS, nextPlanCode: 'pro', nextEffectiveAt: '3000-01-01T00:00:00Z' }),
      ],
      ['has version 0', plan({ version: 0 })],
      ['has a fractional version', plan({ version: 1.5 })],
      ['has an unsafe version', plan({ version: 2 ** 53 })],
      [
        'has next without its date',
        plan({ next: ENTITLEMENTS, nextPlanCode: 'pro' }),
      ],
      ['has a next date without next', plan({ nextEffectiveAt: ANCHOR })],
      ['lacks a field', plan({ current: undefined })],
      [
        'is about another workspace',
        plan({ workspaceId: '11111111-1111-4111-8111-111111111111' }),
      ],
    ])('rejects a plan that %s', async (_case, body) => {
      server.respond(json(200, body));

      await expect(client.getWorkspacePlan(WORKSPACE_ID)).rejects.toThrow(
        ControlPlaneResponseError,
      );
    });

    it('rejects a registration answered for another workspace', async () => {
      server.respond(json(200, PLAN));

      await expect(
        client.registerWorkspace('11111111-1111-4111-8111-111111111111', {
          ownerUserId: 'user-1',
          periodAnchor: new Date(ANCHOR),
        }),
      ).rejects.toThrow(ControlPlaneResponseError);
    });

    it.each<[string, unknown]>([
      ['an id that is not a uuid', { workspaceIds: ['x'], nextCursor: null }],
      ['no cursor', { workspaceIds: [] }],
    ])('rejects plan changes with %s', async (_case, body) => {
      server.respond(json(200, body));

      await expect(client.listPlanChanges(null, 10)).rejects.toThrow(
        ControlPlaneResponseError,
      );
    });

    it('rejects a default plan without credits', async () => {
      server.respond(
        json(200, {
          ...DEFAULT_PLAN,
          entitlements: { limits: {}, features: {} },
        }),
      );

      await expect(client.getDefaultPlan()).rejects.toThrow(
        ControlPlaneResponseError,
      );
    });
  });

  describe('size limit', () => {
    it('accepts a body of exactly 64 KB', async () => {
      server.respond(json(200, planOfSize(MAX_BYTES)));

      await expect(
        client.getWorkspacePlan(WORKSPACE_ID),
      ).resolves.not.toBeNull();
    });

    it('rejects a body of one byte more', async () => {
      server.respond(json(200, planOfSize(MAX_BYTES + 1)));

      await expect(client.getWorkspacePlan(WORKSPACE_ID)).rejects.toThrow(
        ControlPlaneResponseError,
      );
    });

    it('aborts an endless chunked body', async () => {
      let closed!: () => void;
      const connectionClosed = new Promise<void>((resolve) => {
        closed = resolve;
      });
      server.respond((res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        const chunk = 'x'.repeat(8 * 1024);
        const pump = () => {
          while (!res.destroyed && res.write(chunk));
          if (!res.destroyed) res.once('drain', pump);
        };
        res.on('close', closed);
        pump();
      });

      await expect(client.getWorkspacePlan(WORKSPACE_ID)).rejects.toThrow(
        ControlPlaneResponseError,
      );
      await connectionClosed;
    });

    it('counts the decompressed size', async () => {
      server.respond((res) => {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(gzipSync(planOfSize(MAX_BYTES * 4)));
      });

      await expect(client.getWorkspacePlan(WORKSPACE_ID)).rejects.toThrow(
        ControlPlaneResponseError,
      );
    });
  });

  describe('failures', () => {
    it('names the variable to check when the secret is refused', async () => {
      server.respond(json(401, { message: 'no' }));

      const error = await client.getDefaultPlan().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ControlPlaneResponseError);
      expect((error as Error).message).toContain('CONTROL_PLANE_SECRET');
    });

    it.each([400, 401, 403, 409])(
      'reports status %d as a rejected request',
      async (status) => {
        server.respond(json(status, { message: 'no' }));

        const error = await failureOf(client.getDefaultPlan());

        expect(error).toBeInstanceOf(ControlPlaneResponseError);
        expect(error).toMatchObject({ status });
      },
    );

    it('does not treat 404 as an answer to a registration', async () => {
      server.respond(json(404, {}));

      await expect(
        client.registerWorkspace(WORKSPACE_ID, {
          ownerUserId: 'user-1',
          periodAnchor: new Date(ANCHOR),
        }),
      ).rejects.toThrow(ControlPlaneResponseError);
    });

    it.each([500, 502, 503])(
      'reports status %d as unavailable',
      async (status) => {
        server.respond(json(status, {}));

        await expect(client.getDefaultPlan()).rejects.toThrow(
          ControlPlaneUnavailableError,
        );
      },
    );

    it('reports a refused connection as unavailable', async () => {
      const gone = await listen();
      await gone.close();
      const unreachable = new ControlPlaneClient(
        new ControlPlaneMode(true, `${gone.url}/api`, SECRET),
      );

      await expect(unreachable.getDefaultPlan()).rejects.toThrow(
        ControlPlaneUnavailableError,
      );
    });

    it.each<[string, Handler]>([
      ['no answer', () => undefined],
      [
        'a stalled body',
        (res) => {
          res.writeHead(200);
          res.write('{');
        },
      ],
    ])('gives up after 5 seconds on %s', async (_case, handler) => {
      const real = AbortSignal.timeout.bind(AbortSignal);
      const timeout = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation(() => real(200));
      server.respond(handler);

      await expect(client.getDefaultPlan()).rejects.toThrow(
        ControlPlaneUnavailableError,
      );
      expect(timeout).toHaveBeenCalledWith(5_000);
    });

    it('refuses a redirect without sending the secret to its target', async () => {
      const target = await listen();
      try {
        target.respond(json(200, DEFAULT_PLAN));
        server.respond((res) => {
          res.writeHead(307, { location: `${target.url}/stolen` }).end();
        });

        await expect(client.getDefaultPlan()).rejects.toThrow(
          ControlPlaneUnavailableError,
        );
        expect(target.received).toHaveLength(0);
      } finally {
        await target.close();
      }
    });

    it.each<[string, boolean, boolean, boolean]>([
      ['the secret is missing', true, true, false],
      ['the URL is missing', true, false, true],
      ['the mode is off', false, false, false],
    ])('is unavailable when %s', async (_case, enabled, hasUrl, hasSecret) => {
      const unconfigured = new ControlPlaneClient(
        new ControlPlaneMode(
          enabled,
          hasUrl ? `${server.url}/api` : undefined,
          hasSecret ? SECRET : undefined,
        ),
      );

      await expect(unconfigured.getDefaultPlan()).rejects.toThrow(
        ControlPlaneUnavailableError,
      );
      expect(server.received).toHaveLength(0);
    });
  });

  it('never puts the secret in an error or a log', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args);
        });
    }
    // A hostile server that echoes the secret wherever it can
    const handlers: Handler[] = [
      json(401, { message: SECRET }),
      json(500, SECRET),
      json(200, SECRET),
      json(200, {
        ...DEFAULT_PLAN,
        entitlements: { limits: { [SECRET]: -1 }, features: {} },
      }),
      json(200, planOfSize(MAX_BYTES).replace(/x{40}/, SECRET).concat('x')),
      (res) => {
        res.writeHead(302, { location: `/${SECRET}` }).end();
      },
      (res) => {
        res.socket?.destroy();
      },
    ];

    const errors: Error[] = [];
    for (const handler of handlers) {
      server.respond(handler);
      errors.push(await failureOf(client.getDefaultPlan()));
    }
    // fetch quotes an invalid header value in its own error message
    const unsendable = new ControlPlaneClient(
      new ControlPlaneMode(true, `${server.url}/api`, `${SECRET}\nx`),
    );
    errors.push(await failureOf(unsendable.getDefaultPlan()));

    for (const error of errors) {
      expect(error.message).not.toContain(SECRET);
      expect(error.stack).not.toContain(SECRET);
      expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(
        SECRET,
      );
    }
    expect(inspect(logged, { depth: 10 })).not.toContain(SECRET);
    expect(inspect(client, { depth: 10, showHidden: true })).not.toContain(
      SECRET,
    );
  });
});

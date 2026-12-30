/**
 * Every call core makes to the control plane (contract v1). Its answers are
 * untrusted: size capped, validated, and never quoted in an error.
 */
import type { WorkspacePlanSubscription } from '@/modules/workspace-plan/workspace-plan.port';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { CONTROL_PLANE_MODE } from './control-plane-mode';
import type { ControlPlaneMode } from './control-plane-mode';

const TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_LIMIT = 1_000_000_000;

export interface Entitlements {
  /** Keys this version does not know are kept. */
  limits: { monthlyCredits: number } & Record<string, number>;
  features: Record<string, boolean>;
}

export interface WorkspacePlanSnapshot {
  workspaceId: string;
  planCode: string;
  periodAnchor: Date;
  version: number;
  current: Entitlements;
  nextPlanCode: string | null;
  /** Null exactly when `nextEffectiveAt` is. */
  next: Entitlements | null;
  nextEffectiveAt: Date | null;
  revokePlanCreditsIssuedBefore: Date | null;
  subscription: WorkspacePlanSubscription | null;
}

export interface DefaultPlan {
  planCode: string;
  planVersionNo: number;
  entitlements: Entitlements;
}

export interface PlanChanges {
  workspaceIds: string[];
  nextCursor: string | null;
}

/** No usable answer: not configured, network, timeout or a server error. */
export class ControlPlaneUnavailableError extends Error {
  override readonly name = 'ControlPlaneUnavailableError';
}

/** The control plane refused the request or answered something invalid. */
export class ControlPlaneResponseError extends Error {
  override readonly name = 'ControlPlaneResponseError';

  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type Schema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

const limit = z.number().int().min(0).max(MAX_LIMIT);
const positiveInteger = z.number().int().positive().safe();
const planCode = z.string().min(1).max(64);
// Bounded: Postgres refuses some years (0 among them), and one stored date it
// cannot read fails the queries over every snapshot
const date = z
  .string()
  .datetime()
  .transform((value) => new Date(value))
  .pipe(z.date().min(new Date('1970-01-01T00:00:00Z')).max(new Date('2999-12-31T23:59:59.999Z')));

// z.object drops unknown fields; catchall and record keep unknown keys
const entitlements: Schema<Entitlements> = z.object({
  limits: z.object({ monthlyCredits: limit }).catchall(limit),
  features: z.record(z.boolean()),
});

const workspacePlan: Schema<WorkspacePlanSnapshot> = z
  .object({
    workspaceId: z.string(),
    planCode,
    periodAnchor: date,
    version: positiveInteger,
    current: entitlements,
    nextPlanCode: planCode.nullable(),
    next: entitlements.nullable(),
    nextEffectiveAt: date.nullable(),
    revokePlanCreditsIssuedBefore: date.nullable(),
    subscription: z
      .object({
        source: z.string().max(32),
        status: z.string().max(32),
        cancelAtPeriodEnd: z.boolean(),
        currentPeriodEnd: date.nullable(),
      })
      .nullable(),
  })
  .refine((plan) => (plan.next === null) === (plan.nextEffectiveAt === null), {
    path: ['nextEffectiveAt'],
  });

const planChanges: Schema<PlanChanges> = z.object({
  workspaceIds: z.array(z.string().uuid()),
  nextCursor: z.string().max(512).nullable(),
});

const defaultPlan: Schema<DefaultPlan> = z.object({
  planCode,
  planVersionNo: positiveInteger,
  entitlements,
});

interface Call {
  method: 'GET' | 'PUT' | 'DELETE';
  /** For error messages: the route without its ids or query. */
  route: string;
  path: string;
  body?: unknown;
}

/** `encodeURIComponent` leaves dot segments, which the URL parser resolves. */
function segment(value: string): string {
  if (value === '' || value === '.' || value === '..') {
    throw new Error('Invalid workspace id');
  }
  return encodeURIComponent(value);
}

@Injectable()
export class ControlPlaneClient {
  constructor(
    @Inject(CONTROL_PLANE_MODE) private readonly mode: ControlPlaneMode,
  ) {}

  /** Also reports a changed owner; safe to repeat. */
  async registerWorkspace(
    workspaceId: string,
    input: { ownerUserId: string; periodAnchor: Date },
  ): Promise<WorkspacePlanSnapshot> {
    const call: Call = {
      method: 'PUT',
      route: 'PUT /v1/workspaces/:id',
      path: `/v1/workspaces/${segment(workspaceId)}`,
      body: {
        ownerUserId: input.ownerUserId,
        periodAnchor: input.periodAnchor.toISOString(),
      },
    };
    const response = await this.send(call);
    return this.planOf(workspaceId, response, call);
  }

  /** Null when the workspace is not registered. */
  async getWorkspacePlan(
    workspaceId: string,
    options: { refresh?: boolean } = {},
  ): Promise<WorkspacePlanSnapshot | null> {
    const query = options.refresh ? '?refresh=true' : '';
    const call: Call = {
      method: 'GET',
      route: 'GET /v1/workspaces/:id/plan',
      path: `/v1/workspaces/${segment(workspaceId)}/plan${query}`,
    };
    const response = await this.send(call, { allowNotFound: true });
    return response.status === 404
      ? null
      : this.planOf(workspaceId, response, call);
  }

  /** Workspaces whose plan changed since the cursor. */
  async listPlanChanges(
    cursor: string | null,
    limit: number,
  ): Promise<PlanChanges> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== null) query.set('cursor', cursor);
    const call: Call = {
      method: 'GET',
      route: 'GET /v1/plan-changes',
      path: `/v1/plan-changes?${query.toString()}`,
    };
    return this.parse(planChanges, await this.send(call), call);
  }

  /** An unknown workspace counts as deleted. */
  async deleteWorkspace(workspaceId: string): Promise<void> {
    const response = await this.send(
      {
        method: 'DELETE',
        route: 'DELETE /v1/workspaces/:id',
        path: `/v1/workspaces/${segment(workspaceId)}`,
      },
      { allowNotFound: true },
    );
    await response.body?.cancel().catch(() => undefined);
  }

  async getDefaultPlan(): Promise<DefaultPlan> {
    const call: Call = {
      method: 'GET',
      route: 'GET /v1/default-plan',
      path: '/v1/default-plan',
    };
    return this.parse(defaultPlan, await this.send(call), call);
  }

  private async planOf(
    workspaceId: string,
    response: Response,
    call: Call,
  ): Promise<WorkspacePlanSnapshot> {
    const plan = await this.parse(workspacePlan, response, call);
    if (plan.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) {
      throw new ControlPlaneResponseError(
        `The control plane answered ${call.route} about another workspace`,
        response.status,
      );
    }
    return plan;
  }

  /** Resolves only on success, or on 404 when the caller expects it. */
  private async send(
    { method, route, path, body }: Call,
    { allowNotFound = false } = {},
  ): Promise<Response> {
    const { apiUrl, secret } = this.mode;
    if (!apiUrl || !secret) {
      throw new ControlPlaneUnavailableError(
        'The control plane is not configured',
      );
    }

    let response: Response;
    try {
      response = await fetch(`${apiUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${secret}`,
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Following one could hand the secret to another host
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // No cause: fetch quotes an unsendable header, secret included
      throw new ControlPlaneUnavailableError(
        `The control plane did not answer ${route}`,
      );
    }

    const { status } = response;
    if (response.ok) return response;

    // Nothing reads an error body; release the connection
    await response.body?.cancel().catch(() => undefined);
    if (status === 404 && allowNotFound) return response;

    const hint = status === 401 ? ' (check CONTROL_PLANE_SECRET)' : '';
    const message = `The control plane answered ${status} to ${route}${hint}`;
    if (status >= 500) throw new ControlPlaneUnavailableError(message);
    throw new ControlPlaneResponseError(message, status);
  }

  private async parse<T>(
    schema: Schema<T>,
    response: Response,
    { route }: Call,
  ): Promise<T> {
    const text = await this.read(response, route);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new ControlPlaneResponseError(
        `The control plane answered ${route} with invalid JSON`,
        response.status,
      );
    }

    const result = schema.safeParse(value);
    if (!result.success) {
      // Only the first segment is a name of ours; deeper ones are the server's
      const field = result.error.issues[0]?.path[0] ?? 'body';
      throw new ControlPlaneResponseError(
        `The control plane answered ${route} with an invalid ${field}`,
        response.status,
      );
    }
    return result.data;
  }

  /** Counts what arrives (decompressed): `Content-Length` proves nothing. */
  private async read(response: Response, route: string): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value as Uint8Array;
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) break;
        chunks.push(chunk);
      }
    } catch {
      throw new ControlPlaneUnavailableError(
        `The control plane did not finish answering ${route}`,
      );
    }

    if (size > MAX_RESPONSE_BYTES) {
      await reader?.cancel().catch(() => undefined);
      throw new ControlPlaneResponseError(
        `The control plane answered ${route} with more than ${MAX_RESPONSE_BYTES} bytes`,
        response.status,
      );
    }
    return Buffer.concat(chunks).toString('utf8');
  }
}

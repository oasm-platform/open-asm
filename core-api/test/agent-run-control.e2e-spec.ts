// First: AppModule loads the module graph in the order main.ts does.
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { AgentsApprovalsService } from '@/modules/agents/agents.approvals';
import { RunControl } from '@/modules/agents/run-control/run-control';
import { AgentApprovalMode } from '@/modules/agents/enums/agent.enums';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { signIn, wsHeaders } from './helpers/auth';
import {
  cleanupE2eData,
  createUserWithWorkspace,
} from './helpers/workspace';

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Two API instances (two Nest apps in this process) against the one Postgres
 * and Redis, driven over real HTTP.
 *
 * Proofs:
 *  1. A session created through instance A authenticates on instance B.
 *  2. A run registered on A is visible to B, and `POST .../stop` sent to B
 *     aborts it on A.
 *  3. A command approval answered over HTTP on B unblocks the run waiting on A.
 *  4. A plan approval answered over HTTP on B unblocks the run waiting on A,
 *     and the user who does not own the prompt gets a 404.
 */
describe('Agent run control across two API instances', () => {
  jest.setTimeout(90_000);

  let appA: TestApp;
  let appB: TestApp;
  let headersA: Record<string, string>;
  let headersB: Record<string, string>;
  let workspaceId: string;
  let userId: string;
  let otherUserHeaders: Record<string, string>;
  let otherUserId: string;
  const conversationId = randomUUID();
  const cleanupIds = { workspaceIds: [] as string[], userIds: [] as string[] };

  const approvalsA = () => appA.app.get(AgentsApprovalsService);

  beforeAll(async () => {
    appA = await createTestApp();
    appB = await createTestApp();

    const fixture = await createUserWithWorkspace(appA.server, 'run-control');
    workspaceId = fixture.workspace.id;
    userId = fixture.user.userId;
    headersA = fixture.headers;
    // The cookie minted by instance A is the only credential B ever sees
    headersB = { ...fixture.headers };

    const other = await createUserWithWorkspace(appA.server, 'run-control-other');
    otherUserId = other.user.userId;
    otherUserHeaders = other.headers;
    // Re-sign-in on B proves the account itself is shared, not just the cookie
    const cookieOnB = await signIn(appB.server, other.user.email);
    otherUserHeaders = wsHeaders(cookieOnB, other.workspace.id);

    await appA.dataSource.query(
      `INSERT INTO agent_conversations (id, "workspaceId", "llmConfigId", "createdBy")
       VALUES ($1, $2, $3, $4)`,
      [conversationId, workspaceId, randomUUID(), userId],
    );
    cleanupIds.workspaceIds.push(workspaceId, other.workspace.id);
    cleanupIds.userIds.push(userId, otherUserId);
  });

  afterAll(async () => {
    await appA.dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [
      conversationId,
    ]);
    await appA.dataSource.query(
      'DELETE FROM agent_command_approvals WHERE "workspaceId" = $1',
      [workspaceId],
    );
    await cleanupE2eData(appA.dataSource, cleanupIds);
    await closeTestApp(appB.app);
    await closeTestApp(appA.app);
  });

  it('authenticates on instance B with a session created on instance A', async () => {
    await request(appB.server)
      .get('/api/agents/modes')
      .set(headersB)
      .expect(200);
  });

  it('shows a run on A to B, and stops it when the stop request reaches B', async () => {
    const run = new AbortController();
    await appA.app.get(RunControl).register(conversationId, run);

    await expect(appB.app.get(RunControl).isActive(conversationId)).resolves.toBe(
      true,
    );

    const res = await request(appB.server)
      .post(`/api/agents/conversations/${conversationId}/stop`)
      .set(headersB)
      .expect(200);
    expect((res.body as { message: string }).message).toBe('Response stopped');
    await settle();
    expect(run.signal.aborted).toBe(true);

    // The run saves its stopped state and clears itself
    await appA.app.get(RunControl).clear(conversationId, run);
    await expect(appB.app.get(RunControl).isActive(conversationId)).resolves.toBe(
      false,
    );
    const again = await request(appB.server)
      .post(`/api/agents/conversations/${conversationId}/stop`)
      .set(headersB)
      .expect(200);
    expect((again.body as { message: string }).message).toBe('No active response');
  });

  it('supersedes a run on A when a newer run registers on B', async () => {
    const older = new AbortController();
    const newer = new AbortController();
    await appA.app.get(RunControl).register(conversationId, older);
    await appB.app.get(RunControl).register(conversationId, newer);
    await settle();

    expect(older.signal.aborted).toBe(true);
    expect(newer.signal.aborted).toBe(false);
    await appB.app.get(RunControl).clear(conversationId, newer);
  });

  it('unblocks a command waiting on A when the approval is answered on B', async () => {
    const emitter = new EventEmitter();
    const prompt = new Promise<{ approvalId: string }>((resolve) =>
      emitter.once('approval-required', resolve),
    );
    const decision = approvalsA().authorize(
      `nmap -sV ${randomUUID()}.example.com`,
      'tool-call-1',
      {
        userId,
        workspaceId,
        conversationId,
        mode: AgentApprovalMode.MANUAL,
      },
      emitter,
    );
    const { approvalId } = await prompt;

    // Someone else, in another workspace, cannot answer it
    await request(appB.server)
      .patch(`/api/agents/command-approvals/${approvalId}`)
      .set(otherUserHeaders)
      .send({ status: 'approved' })
      .expect(404);

    await request(appB.server)
      .patch(`/api/agents/command-approvals/${approvalId}`)
      .set(headersB)
      .send({ status: 'approved' })
      .expect(200);

    await expect(decision).resolves.toEqual({ allowed: true });
  });

  it('does not stop the run when "allow all" is chosen for its conversation', async () => {
    // Real Redis hands every channel's messages to every callback of a
    // connection; the sync announcement names the conversation of a live run
    const run = new AbortController();
    await appA.app.get(RunControl).register(conversationId, run);
    const emitter = new EventEmitter();
    const prompt = new Promise<{ approvalId: string }>((resolve) =>
      emitter.once('approval-required', resolve),
    );
    const decision = approvalsA().authorize(
      `nmap ${randomUUID()}.example.com`,
      'tool-call-3',
      { userId, workspaceId, conversationId, mode: AgentApprovalMode.MANUAL },
      emitter,
    );
    const { approvalId } = await prompt;

    await request(appB.server)
      .patch(`/api/agents/command-approvals/${approvalId}`)
      .set(headersB)
      .send({ status: 'approved', allowConversation: true })
      .expect(200);
    await expect(decision).resolves.toEqual({ allowed: true });
    await settle();

    expect(run.signal.aborted).toBe(false);
    await appA.app.get(RunControl).clear(conversationId, run);
  });

  it('unblocks a plan waiting on A when the plan is answered on B', async () => {
    const emitter = new EventEmitter();
    const prompt = new Promise<{ approvalId: string }>((resolve) =>
      emitter.once('approval-required', resolve),
    );
    const decision = approvalsA().requestPlanApproval(
      ['scan', 'report'],
      'tool-call-2',
      {
        userId,
        workspaceId,
        conversationId,
        mode: AgentApprovalMode.MANUAL,
      },
      emitter,
    );
    const { approvalId } = await prompt;

    await request(appB.server)
      .patch(`/api/agents/plan-approvals/${approvalId}`)
      .set(otherUserHeaders)
      .send({ status: 'approved' })
      .expect(404);

    await request(appB.server)
      .patch(`/api/agents/plan-approvals/${approvalId}`)
      .set(headersB)
      .send({ status: 'approved', mode: 'auto' })
      .expect(200);

    await expect(decision).resolves.toEqual({
      allowed: true,
      mode: AgentApprovalMode.AUTO,
    });
    // headersA is the same identity as headersB; only the instance differs
    expect(headersA['Cookie']).toBe(headersB['Cookie']);
  });
});

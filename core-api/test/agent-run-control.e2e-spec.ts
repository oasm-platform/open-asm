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

/** Only for what must NOT happen: a positive check polls with `until` */
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (
  what: string,
  probe: () => boolean | Promise<boolean>,
  ms = 5_000,
): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/**
 * Two API instances (two Nest apps in this process) against the one Postgres
 * and Redis, driven over real HTTP.
 *
 * Proofs:
 *  1. A session created through instance A authenticates on instance B.
 *  2. A run registered on A is visible to B, and `POST .../stop` sent to B
 *     aborts it on A.
 *  3. A command approval answered over HTTP on B unblocks the run waiting on A,
 *     and the user who does not own the prompt gets a 404.
 */
describe('Agent run control across two API instances', () => {
  jest.setTimeout(90_000);

  let appA: TestApp;
  let appB: TestApp;
  // The cookie minted by instance A, sent to instance B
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
    // The cookie minted by instance A is the only credential B ever sees
    headersB = { ...fixture.headers };

    const other = await createUserWithWorkspace(appA.server, 'run-control-other');
    otherUserId = other.user.userId;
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
    if (appA) {
      await appA.dataSource.query(
        'DELETE FROM agent_conversations WHERE id = $1',
        [conversationId],
      );
      if (workspaceId) {
        await appA.dataSource.query(
          'DELETE FROM agent_command_approvals WHERE "workspaceId" = $1',
          [workspaceId],
        );
      }
      await cleanupE2eData(appA.dataSource, cleanupIds);
    }
    if (appB) await closeTestApp(appB.app);
    if (appA) await closeTestApp(appA.app);
  });

  /**
   * Asks for a command approval on A. The prompt rejects when authorize ends
   * without having asked, so a failing authorize fails the test at once.
   */
  const requestApproval = (
    command: string,
    toolCallId: string,
  ) => {
    const emitter = new EventEmitter();
    let fail!: (reason: unknown) => void;
    const prompt = new Promise<{ approvalId: string }>((resolve, reject) => {
      emitter.once('approval-required', resolve);
      fail = reject;
    });
    const decision = approvalsA().authorize(
      command,
      toolCallId,
      { userId, workspaceId, conversationId, mode: AgentApprovalMode.MANUAL },
      emitter,
    );
    decision.then(
      () => fail(new Error('authorize resolved without asking for approval')),
      fail,
    );
    return { prompt, decision };
  };

  it('authenticates on instance B with a session created on instance A', async () => {
    // The identity is the one of instance A; only the instance differs
    await request(appB.server)
      .get('/api/agents/modes')
      .set(headersB)
      .expect(200);
  });

  it('shows a run on A to B, and stops it when the stop request reaches B', async () => {
    const run = new AbortController();
    await appA.app.get(RunControl).register(conversationId, run);
    try {
      await expect(
        appB.app.get(RunControl).isActive(conversationId),
      ).resolves.toBe(true);

      const res = await request(appB.server)
        .post(`/api/agents/conversations/${conversationId}/stop`)
        .set(headersB)
        .expect(200);
      expect((res.body as { message: string }).message).toBe('Response stopped');
      await until('the stop to abort the run on A', () => run.signal.aborted);
    } finally {
      // The run saves its stopped state and clears itself
      await appA.app.get(RunControl).clear(conversationId, run);
    }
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
    try {
      await appB.app.get(RunControl).register(conversationId, newer);
      await until('the older run to be superseded', () => older.signal.aborted);
      expect(newer.signal.aborted).toBe(false);
    } finally {
      await appB.app.get(RunControl).clear(conversationId, newer);
    }
  });

  it('unblocks a command waiting on A when the approval is answered on B', async () => {
    const { prompt, decision } = requestApproval(
      `nmap -sV ${randomUUID()}.example.com`,
      'tool-call-1',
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
    try {
      const { prompt, decision } = requestApproval(
        `nmap ${randomUUID()}.example.com`,
        'tool-call-3',
      );
      const { approvalId } = await prompt;

      await request(appB.server)
        .patch(`/api/agents/command-approvals/${approvalId}`)
        .set(headersB)
        .send({ status: 'approved', allowConversation: true })
        .expect(200);
      await expect(decision).resolves.toEqual({ allowed: true });
      // Negative check: give a wrong abort time to arrive
      await settle();

      expect(run.signal.aborted).toBe(false);
    } finally {
      await appA.app.get(RunControl).clear(conversationId, run);
    }
  });
});

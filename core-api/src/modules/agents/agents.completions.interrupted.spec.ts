import { AgentsCompletionsService } from './agents.completions';
import { RunInterruptedError } from './run-control/run-control';

/** A run cut off by a drain is saved flagged `interrupted`; a user stop is not */
describe('AgentsCompletionsService.settleStreamingMessage', () => {
  type Settle = (
    messageId: string,
    status: 'aborted' | 'error',
    abortSignal?: AbortSignal,
  ) => Promise<void>;

  function build() {
    const set = jest.fn().mockReturnThis();
    const setParameter = jest.fn().mockReturnThis();
    const builder = {
      update: jest.fn().mockReturnThis(),
      set,
      setParameter,
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    const service = Object.assign(
      Object.create(AgentsCompletionsService.prototype) as object,
      { messageRepository: { createQueryBuilder: () => builder } },
    );
    const settle = (
      service as unknown as { settleStreamingMessage: Settle }
    ).settleStreamingMessage.bind(service);
    /** The SQL expression the metadata column is set to */
    const metadataSql = () =>
      (
        (set.mock.calls[0] as [{ metadata: () => string }])[0].metadata
      )();
    return { settle, metadataSql, setParameter };
  }

  it('flags the message interrupted when a drain aborted the run', async () => {
    const { settle, metadataSql } = build();
    const run = new AbortController();
    run.abort(new RunInterruptedError());

    await settle('m1', 'aborted', run.signal);

    expect(metadataSql()).toContain("'{interrupted}'");
    expect(metadataSql()).toContain("'{status}'");
  });

  it('does not flag a run the user stopped', async () => {
    const { settle, metadataSql } = build();
    const run = new AbortController();
    run.abort();

    await settle('m1', 'aborted', run.signal);

    expect(metadataSql()).not.toContain('interrupted');
  });

  it('does not flag a failed run without a signal', async () => {
    const { settle, metadataSql } = build();

    await settle('m1', 'error');

    expect(metadataSql()).not.toContain('interrupted');
  });
});

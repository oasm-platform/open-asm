import { Logger } from '@nestjs/common';
import { explorationChannel, parseStreamPart, publishStreamPart } from './exploration-stream';

describe('exploration stream parts', () => {
  afterEach(() => jest.restoreAllMocks());

  it('has one channel per conversation', () => {
    expect(explorationChannel('c1')).toBe('agents:exploration:chan:c1');
  });

  it.each(['data-operator-question', 'data-operator-question-resolved', 'data-exploration-updated'])(
    'accepts a %s part with an object payload',
    (type) => {
      expect(parseStreamPart(JSON.stringify({ type, data: { id: 'x' } }))).toEqual({ type, data: { id: 'x' } });
    },
  );

  it.each([
    'not json',
    JSON.stringify({ type: 'data-something-else', data: {} }),
    JSON.stringify({ type: 'data-exploration-updated' }),
    JSON.stringify({ type: 'data-exploration-updated', data: 'text' }),
    JSON.stringify({ type: 'data-exploration-updated', data: null }),
    'null',
  ])('drops a message that is not one of ours: %s', (raw) => {
    expect(parseStreamPart(raw)).toBeNull();
  });

  it('publishes the part as JSON on the conversation channel', async () => {
    const redis = { publish: jest.fn().mockResolvedValue(1) };
    await publishStreamPart(redis, 'c1', { type: 'data-exploration-updated', data: { taskId: 't1' } });
    expect(redis.publish).toHaveBeenCalledWith(
      'agents:exploration:chan:c1',
      JSON.stringify({ type: 'data-exploration-updated', data: { taskId: 't1' } }),
    );
  });

  it('never throws when Redis cannot publish', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const redis = { publish: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(
      publishStreamPart(redis, 'c1', { type: 'data-operator-question', data: {} }),
    ).resolves.toBeUndefined();
  });
});

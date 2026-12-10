import { toUserPushEvent, USER_PUSH_EVENTS } from './client-events';

describe('toUserPushEvent', () => {
  it('keeps a worker join push as ids only', () => {
    expect(
      toUserPushEvent(
        JSON.stringify({
          id: 'e-1',
          type: 'worker.joined',
          time: '2026-12-08T00:00:00.000Z',
          resourceType: 'worker',
          resourceId: 'w-1',
          joinKeyId: 'gk-1',
        }),
      ),
    ).toEqual({
      id: 'e-1',
      type: 'worker.joined',
      time: '2026-12-08T00:00:00.000Z',
      resourceType: 'worker',
      resourceId: 'w-1',
      joinKeyId: 'gk-1',
    });
  });

  it('toUserPushEvent drops types outside USER_PUSH_EVENTS', () => {
    expect(USER_PUSH_EVENTS).toEqual(['worker.joined', 'worker.rejoined']);
    expect(
      toUserPushEvent(JSON.stringify({ id: 'e-1', type: 'worker.removed' })),
    ).toBeUndefined();
    expect(
      toUserPushEvent(
        JSON.stringify({ id: 'e-1', type: 'workspace.api_key.rotated' }),
      ),
    ).toBeUndefined();
  });

  it('toUserPushEvent drops malformed JSON and keeps only the string ClientEvent fields', () => {
    expect(toUserPushEvent('{not json')).toBeUndefined();
    expect(toUserPushEvent('null')).toBeUndefined();
    expect(toUserPushEvent(JSON.stringify({ type: 'worker.joined' }))).toBeUndefined();
    expect(
      toUserPushEvent(
        JSON.stringify({
          id: 'e-1',
          type: 'worker.joined',
          resourceId: 42,
          joinKeyId: { nested: true },
          token: 'secret',
          actor: { email: 'admin@example.com' },
        }),
      ),
    ).toEqual({ id: 'e-1', type: 'worker.joined' });
  });
});

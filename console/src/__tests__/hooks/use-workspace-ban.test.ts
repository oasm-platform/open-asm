import { describe, expect, it } from 'vitest';
import { getWorkspaceBan } from '@/hooks/use-workspace-ban';

const row = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'ws-1',
    isBanned: false,
    banReason: null,
    banExpires: null,
    ...overrides,
  }) as Parameters<typeof getWorkspaceBan>[0];

describe('getWorkspaceBan', () => {
  it('is not banned without a workspace', () => {
    expect(getWorkspaceBan(undefined)).toEqual({
      isBanned: false,
      reason: null,
      expiresAt: null,
      workspaceId: null,
    });
  });

  it('is not banned for a normal workspace', () => {
    expect(getWorkspaceBan(row())).toMatchObject({ isBanned: false, reason: null });
  });

  it('carries the reason of a permanent ban', () => {
    expect(getWorkspaceBan(row({ isBanned: true, banReason: 'abuse' }))).toEqual({
      isBanned: true,
      reason: 'abuse',
      expiresAt: null,
      workspaceId: 'ws-1',
    });
  });

  it('carries the end date of a timed ban', () => {
    expect(
      getWorkspaceBan(row({ isBanned: true, banReason: 'abuse', banExpires: '2026-12-08' })),
    ).toMatchObject({ isBanned: true, expiresAt: '2026-12-08' });
  });

  it('trusts the server flag: leftover ban fields do not make it banned', () => {
    expect(
      getWorkspaceBan(row({ isBanned: false, banReason: 'old', banExpires: '2020-01-01' })),
    ).toMatchObject({ isBanned: false, reason: null, expiresAt: null });
  });
});

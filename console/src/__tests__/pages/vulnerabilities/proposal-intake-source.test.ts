import { describe, expect, it } from 'vitest';
import type { VulnerabilitySourceDetailDto } from '@/services/apis/gen/queries';
import { pickIntakeSource, readEvidence } from '@/pages/vulnerabilities/components/review/proposal-review';

const source = (overrides: Record<string, unknown>): VulnerabilitySourceDetailDto =>
  ({
    id: 's',
    kind: 'external_agent',
    channel: 'mcp',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }) as unknown as VulnerabilitySourceDetailDto;

describe('pickIntakeSource', () => {
  it('names the key whose evidence the review shows, not the oldest source', () => {
    const sources = [
      source({ id: 'a', apiKey: { id: 'k1', name: 'Key A' }, evidence: { notes: 'from A' } }),
      source({
        id: 'b',
        createdAt: '2026-01-02T00:00:00.000Z',
        apiKey: { id: 'k2', name: 'Key B' },
        evidence: { notes: 'from B' },
      }),
    ];

    expect(readEvidence(sources)?.notes).toBe('from B');
    expect(pickIntakeSource(sources)?.id).toBe('b');
  });

  it('falls back to the newest REST/MCP source when the evidence is from elsewhere', () => {
    const sources = [
      source({ id: 'a' }),
      source({ id: 'b', createdAt: '2026-01-02T00:00:00.000Z', channel: 'api', kind: 'user' }),
      source({
        id: 'c',
        createdAt: '2026-01-03T00:00:00.000Z',
        channel: 'agent',
        kind: 'ai_agent',
        evidence: { notes: 'agent' },
      }),
    ];

    expect(pickIntakeSource(sources)?.id).toBe('b');
  });

  it('is undefined without any REST/MCP source', () => {
    expect(pickIntakeSource([source({ channel: 'console', kind: 'user' })])).toBeUndefined();
  });
});

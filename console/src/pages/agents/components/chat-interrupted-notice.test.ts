import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { isInterrupted } from './chat-interrupted-notice';

const message = (role: UIMessage['role'], metadata?: unknown): UIMessage =>
  ({ id: 'm', role, parts: [], ...(metadata ? { metadata } : {}) }) as UIMessage;

describe('isInterrupted', () => {
  it('is true for an assistant answer a shutdown cut off', () => {
    expect(isInterrupted([message('user'), message('assistant', { interrupted: true })])).toBe(true);
  });

  it('is false for a finished answer, a user message or an empty chat', () => {
    expect(isInterrupted([message('assistant', { status: 'completed' })])).toBe(false);
    expect(isInterrupted([message('assistant', { interrupted: true }), message('user')])).toBe(false);
    expect(isInterrupted([])).toBe(false);
  });
});

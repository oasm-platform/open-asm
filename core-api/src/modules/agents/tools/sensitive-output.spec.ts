import { toTranscriptStep } from '../agents.subagents';
import { REDACTED, redactSensitiveOutput } from './sensitive-output';

describe('redactSensitiveOutput', () => {
  it('hides the answer of a sensitive ask_operator result', () => {
    expect(
      redactSensitiveOutput('ask_operator', { answered: true, answer: '123456', sensitive: true }),
    ).toEqual({ answered: true, answer: REDACTED, sensitive: true });
  });

  it('keeps a non-sensitive answer and other tools untouched', () => {
    const plain = { answered: true, answer: 'staging', sensitive: false };
    expect(redactSensitiveOutput('ask_operator', plain)).toBe(plain);
    const other = { answer: 'x', sensitive: true };
    expect(redactSensitiveOutput('query_attack_surface', other)).toBe(other);
    expect(redactSensitiveOutput('ask_operator', 'text')).toBe('text');
  });

  it('keeps a secret out of the subagent transcript', () => {
    const step = toTranscriptStep({
      text: '',
      content: [
        { type: 'tool-call', toolCallId: 't1', toolName: 'ask_operator', input: { question: 'otp?' } },
        {
          type: 'tool-result',
          toolCallId: 't1',
          toolName: 'ask_operator',
          input: {},
          output: { answered: true, answer: '987654', sensitive: true },
        },
      ],
    } as never);

    expect(JSON.stringify(step)).not.toContain('987654');
    expect(JSON.stringify(step)).toContain(REDACTED);
  });
});

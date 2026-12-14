export const REDACTED = '[redacted]';

/**
 * What may be stored of a tool result. The answer of a sensitive operator
 * question (an OTP, a credential) goes to the run that asked and nowhere else,
 * so it is hidden from every saved copy: the subagent transcript and the
 * message's tool calls.
 */
export function redactSensitiveOutput(toolName: string, output: unknown): unknown {
  if (toolName !== 'ask_operator') return output;
  if (typeof output !== 'object' || output === null) return output;
  const result = output as Record<string, unknown>;
  return result.sensitive === true && 'answer' in result
    ? { ...result, answer: REDACTED }
    : output;
}

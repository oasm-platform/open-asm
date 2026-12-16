import { DEFAULT_MAX_STEPS, segmentLimit, stepLimit } from './step-limit';

describe('stepLimit', () => {
  const prepare = (stepNumber: number, instructions?: string) =>
    stepLimit(3).prepareStep!({ stepNumber, instructions } as any);

  it('leaves the steps before the last one untouched', () => {
    expect(prepare(0, 'sys')).toEqual({});
    expect(prepare(1, 'sys')).toEqual({});
  });

  it('turns tools off on the last step and keeps the system prompt', () => {
    expect(prepare(2, 'sys')).toEqual({
      toolChoice: 'none',
      instructions: [
        { role: 'system', content: 'sys' },
        { role: 'system', content: expect.stringContaining('Step limit') },
      ],
    });
  });

  it('stops after maxSteps steps', () => {
    const { stopWhen } = stepLimit(3);
    expect(stopWhen({ steps: [{}, {}] } as any)).toBe(false);
    expect(stopWhen({ steps: [{}, {}, {}] } as any)).toBe(true);
  });

  it('omits the summary step when forceSummary is off', () => {
    const limit = stepLimit(3, { forceSummary: false });
    expect(limit.prepareStep).toBeUndefined();
    expect(limit.stopWhen({ steps: [{}, {}, {}] } as any)).toBe(true);
  });
});

describe('DEFAULT_MAX_STEPS', () => {
  it('gives an agent 100 steps when nothing else sets a budget', () => {
    expect(DEFAULT_MAX_STEPS).toBe(100);
  });
});

describe('segmentLimit', () => {
  const at = (now: number) => () => now;

  it('leaves a step alone while steps and time remain', () => {
    const limit = segmentLimit(5, {
      deadlineAt: 1_000,
      final: false,
      now: at(10),
    });
    expect(
      limit.prepareStep({ stepNumber: 0, instructions: 'sys' } as any),
    ).toEqual({});
    expect(limit.wrappedUp()).toBe(false);
  });

  it('asks for a handoff summary once the deadline passed, and remembers it', () => {
    const limit = segmentLimit(5, {
      deadlineAt: 1_000,
      final: false,
      now: at(1_000),
    });
    expect(
      limit.prepareStep({ stepNumber: 1, instructions: 'sys' } as any),
    ).toEqual({
      toolChoice: 'none',
      instructions: [
        { role: 'system', content: 'sys' },
        { role: 'system', content: expect.stringContaining('handoff') },
      ],
    });
    expect(limit.wrappedUp()).toBe(true);
  });

  it('asks for a handoff summary on the last step of the budget', () => {
    const limit = segmentLimit(3, {
      deadlineAt: 1_000,
      final: false,
      now: at(0),
    });
    expect(
      limit.prepareStep({ stepNumber: 2, instructions: 'sys' } as any),
    ).toMatchObject({
      toolChoice: 'none',
    });
    expect(limit.wrappedUp()).toBe(true);
  });

  it('asks for the final report, not a handoff, in the final segment', () => {
    const limit = segmentLimit(3, { deadlineAt: 0, final: true, now: at(5) });
    const prepared = limit.prepareStep({
      stepNumber: 0,
      instructions: 'sys',
    } as any) as {
      instructions: Array<{ content: string }>;
    };
    expect(prepared.instructions[1].content).toContain('final');
    expect(prepared.instructions[1].content).not.toContain('handoff');
  });

  it('stops after maxSteps steps', () => {
    const { stopWhen } = segmentLimit(3, {
      deadlineAt: 1_000,
      final: false,
      now: at(0),
    });
    expect(stopWhen({ steps: [{}, {}] } as any)).toBe(false);
    expect(stopWhen({ steps: [{}, {}, {}] } as any)).toBe(true);
  });
});

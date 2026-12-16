import type { PrepareStepFunction, ToolSet } from 'ai';
import { isStepCount } from 'ai';

/** Steps of a tool loop when neither the agent nor the user config sets one. */
export const DEFAULT_MAX_STEPS = 100;

const FINAL_STEP_NOTE =
  'Step limit reached: no more tool calls. Answer now from what you already have, and say what is left unfinished.';

/**
 * Caps a tool loop at `maxSteps` steps.
 *
 * With `forceSummary` (the default), the last step gets no tools, so the model
 * must write an answer instead of ending on a bare tool call. That is right for
 * a single-shot run that will not continue.
 *
 * The continuation loop passes `forceSummary: false` for its ongoing
 * iterations: it needs the step that hit the cap to keep its natural
 * finishReason (`tool-calls`) so it can tell the model was still working and
 * open another iteration. It forces the summary only on the iteration it knows
 * is the last one.
 */
export function stepLimit(
  maxSteps: number,
  { forceSummary = true }: { forceSummary?: boolean } = {},
) {
  const stopWhen = isStepCount(maxSteps);
  if (!forceSummary) return { stopWhen };

  const prepareStep: PrepareStepFunction<ToolSet> = ({
    stepNumber,
    instructions,
  }) => {
    if (stepNumber < maxSteps - 1) return {};
    const system =
      instructions === undefined
        ? []
        : typeof instructions === 'string'
          ? [{ role: 'system' as const, content: instructions }]
          : Array.isArray(instructions)
            ? instructions
            : [instructions];
    return {
      toolChoice: 'none',
      instructions: [...system, { role: 'system', content: FINAL_STEP_NOTE }],
    };
  };
  return { stopWhen, prepareStep };
}

export const HANDOFF_NOTE =
  "This segment's time or step budget is used up: no more tool calls. Write a handoff summary so a fresh run can continue without your context: what you did, what you found (hosts, ports, endpoints, evidence), what is unfinished, and the exact next steps. Keep everything from earlier summaries that still matters.";

export const FINAL_REPORT_NOTE =
  "The last segment's budget is used up: no more tool calls. Write the final report from what you already have, and say clearly what is left unfinished.";

/**
 * Caps one segment of a long subagent run at `maxSteps` steps and at a soft
 * deadline. Past either, the next step gets no tools, so the model writes a
 * summary instead of ending on a bare tool call: a handoff for the next
 * segment, or the final report when this is the last one.
 *
 * `wrappedUp()` tells the caller the segment ended on that summary rather
 * than on the model finishing the task by itself.
 */
export function segmentLimit(
  maxSteps: number,
  {
    deadlineAt,
    final,
    now = Date.now,
  }: { deadlineAt: number; final: boolean; now?: () => number },
) {
  let wrapped = false;
  const stopWhen = isStepCount(maxSteps);
  const prepareStep: PrepareStepFunction<ToolSet> = ({
    stepNumber,
    instructions,
  }) => {
    if (stepNumber < maxSteps - 1 && now() < deadlineAt) return {};
    wrapped = true;
    const system =
      instructions === undefined
        ? []
        : typeof instructions === 'string'
          ? [{ role: 'system' as const, content: instructions }]
          : Array.isArray(instructions)
            ? instructions
            : [instructions];
    return {
      toolChoice: 'none',
      instructions: [
        ...system,
        { role: 'system', content: final ? FINAL_REPORT_NOTE : HANDOFF_NOTE },
      ],
    };
  };
  return { stopWhen, prepareStep, wrappedUp: () => wrapped };
}

/**
 * SQL predicate over `job_histories.steps`: a run cancel stopped a step before
 * it was ever dispatched. Such a step left no job row, so a status rolled up
 * from the jobs alone would read the cancelled run as completed or failed.
 *
 * A dispatched step carries `dispatchedAt`, also when the engine marked it
 * `run-cancelled` for a single cancelled job: that job can be re-run, so it
 * speaks for itself.
 *
 * @param stepsColumn - SQL expression of the jsonb column, never user input.
 */
export function runStoppedBeforeDispatchSql(stepsColumn: string): string {
  return `EXISTS (SELECT 1 FROM jsonb_each(${stepsColumn}) AS step
           WHERE step.value ->> 'reason' = 'run-cancelled'
             AND step.value ->> 'dispatchedAt' IS NULL)`;
}

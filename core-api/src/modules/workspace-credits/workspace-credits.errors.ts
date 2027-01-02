import { ConflictError } from '@/common/errors/domain.errors';

/** A debit asked for more credits than the workspace can use. HTTP 409. */
export class InsufficientCreditsError extends ConflictError {
  constructor(
    readonly required: number,
    readonly available: number,
  ) {
    super(`Not enough credits: ${required} required, ${available} available`);
  }
}

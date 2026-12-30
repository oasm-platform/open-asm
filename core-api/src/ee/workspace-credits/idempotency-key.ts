import { InvalidInputError } from '@/common/errors/domain.errors';
import { MAX_IDEMPOTENCY_KEY_LENGTH } from './workspace-credits.constants';

export function assertIdempotencyKey(idempotencyKey: string): void {
  if (idempotencyKey.length < 1 || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new InvalidInputError(
      `idempotencyKey must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    );
  }
}

/** The key names a transaction that is not the one being asked for. */
export const reusedIdempotencyKey = () =>
  new InvalidInputError('idempotencyKey was already used for another transaction');

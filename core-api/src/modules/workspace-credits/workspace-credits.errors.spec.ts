import { ConflictError } from '@/common/errors/domain.errors';
import { isConflict } from '@/common/errors/error-checks';
import { InsufficientCreditsError } from './workspace-credits.errors';

describe('InsufficientCreditsError', () => {
  it('is a conflict that carries what was needed and what was there', () => {
    const error = new InsufficientCreditsError(120, 30);

    expect(error).toBeInstanceOf(ConflictError);
    expect(isConflict(error)).toBe(true);
    expect(error.required).toBe(120);
    expect(error.available).toBe(30);
    expect(error.message).toBe('Not enough credits: 120 required, 30 available');
  });
});

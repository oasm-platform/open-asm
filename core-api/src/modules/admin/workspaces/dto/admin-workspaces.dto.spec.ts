import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BanWorkspaceDto } from './admin-workspaces.dto';

const errorsFor = async (payload: Record<string, unknown>) =>
  (await validate(plainToInstance(BanWorkspaceDto, payload))).map(
    (error) => error.property,
  );

describe('BanWorkspaceDto', () => {
  it('accepts a ban with a reason and no expiry', async () => {
    await expect(
      errorsFor({ isBanned: true, banReason: 'abuse' }),
    ).resolves.toEqual([]);
  });

  it('requires a reason when banning', async () => {
    await expect(errorsFor({ isBanned: true })).resolves.toContain('banReason');
    await expect(
      errorsFor({ isBanned: true, banReason: '   ' }),
    ).resolves.toContain('banReason');
  });

  it('does not require a reason when unbanning', async () => {
    await expect(errorsFor({ isBanned: false })).resolves.toEqual([]);
  });

  it('limits the reason to 500 characters', async () => {
    await expect(
      errorsFor({ isBanned: true, banReason: 'x'.repeat(501) }),
    ).resolves.toContain('banReason');
  });

  it('rejects an expiry that is not a positive integer', async () => {
    for (const banExpiresIn of [0, -1, 1.5]) {
      await expect(
        errorsFor({ isBanned: true, banReason: 'abuse', banExpiresIn }),
      ).resolves.toContain('banExpiresIn');
    }
  });

  it('rejects an expiry that would not make a valid date', async () => {
    await expect(
      errorsFor({ isBanned: true, banReason: 'abuse', banExpiresIn: 1e14 }),
    ).resolves.toContain('banExpiresIn');
  });

  it('accepts an expiry of ten years', async () => {
    await expect(
      errorsFor({ isBanned: true, banReason: 'abuse', banExpiresIn: 315_360_000 }),
    ).resolves.toEqual([]);
  });
});

import { TypeOrmKeyOwnerDirectory } from './typeorm-key-owner.directory';

function setup() {
  const users = { find: jest.fn().mockResolvedValue([]), findOne: jest.fn() };
  return { directory: new TypeOrmKeyOwnerDirectory(users as never), users };
}

describe('TypeOrmKeyOwnerDirectory', () => {
  describe('findSummaries', () => {
    it('does not query for no ids', async () => {
      const { directory, users } = setup();

      await expect(directory.findSummaries([])).resolves.toEqual(new Map());

      expect(users.find).not.toHaveBeenCalled();
    });

    it('exposes only id, name and image', async () => {
      const { directory, users } = setup();
      users.find.mockResolvedValue([
        { id: 'u-1', name: 'Alice', image: 'a.png', email: 'a@x.io', banReason: 'x' },
        { id: 'u-2', name: 'Bob', image: undefined, email: 'b@x.io' },
      ]);

      const found = await directory.findSummaries(['u-1', 'u-2', 'u-1']);

      expect(found.get('u-1')).toEqual({ id: 'u-1', name: 'Alice', image: 'a.png' });
      expect(found.get('u-2')).toEqual({ id: 'u-2', name: 'Bob', image: null });
      const call = users.find.mock.calls[0][0] as { select: Record<string, boolean> };
      expect(Object.keys(call.select).sort()).toEqual(['id', 'image', 'name']);
    });
  });

  describe('findAccount', () => {
    it('is null for an unknown user', async () => {
      const { directory, users } = setup();
      users.findOne.mockResolvedValue(null);

      await expect(directory.findAccount('u-1')).resolves.toBeNull();
    });

    it('maps the row, turning the date column into a Date and null flags into false', async () => {
      const { directory, users } = setup();
      users.findOne.mockResolvedValue({
        id: 'u-1',
        email: 'a@x.io',
        emailVerified: true,
        name: 'Alice',
        image: undefined,
        role: 'user',
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
        banned: null,
        banExpires: '2026-12-01',
      });

      const account = await directory.findAccount('u-1');

      expect(account).toMatchObject({
        id: 'u-1',
        email: 'a@x.io',
        name: 'Alice',
        image: null,
        banned: false,
      });
      expect(account?.banExpires).toEqual(new Date('2026-12-01'));
    });

    it('keeps a missing ban expiry as null', async () => {
      const { directory, users } = setup();
      users.findOne.mockResolvedValue({
        id: 'u-1',
        email: 'a@x.io',
        emailVerified: true,
        name: 'Alice',
        role: 'user',
        createdAt: new Date(),
        updatedAt: new Date(),
        banned: true,
        banExpires: null,
      });

      const account = await directory.findAccount('u-1');

      expect(account).toMatchObject({ banned: true, banExpires: null });
    });
  });
});

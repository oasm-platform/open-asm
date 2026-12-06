import { SortOrder } from '@/common/dtos/get-many-base.dto';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';

import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AdminWorkspacesService } from './admin-workspaces.service';
import { GetManyAdminWorkspacesDto } from './dto/admin-workspaces.dto';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';

const owner = {
  id: 'user-1',
  name: 'Jane',
  email: 'jane@example.com',
  image: undefined,
  role: 'user',
};

const workspaceRow = {
  id: 'ws-1',
  name: 'Acme',
  description: undefined,
  owner,
  isAssetsDiscovery: true,
  isAutoEnableAssetAfterDiscovered: false,
  archivedAt: null,
  dek: 'encrypted-dek',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-02T00:00:00Z'),
} as unknown as Workspace;

const query = (overrides: Partial<GetManyAdminWorkspacesDto> = {}) =>
  Object.assign(new GetManyAdminWorkspacesDto(), overrides);

describe('AdminWorkspacesService', () => {
  let service: AdminWorkspacesService;
  let queryBuilder: Record<string, jest.Mock>;
  let workspacesRepository: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
    findOneBy: jest.Mock;
    update: jest.Mock;
    query: jest.Mock;
  };

  beforeEach(async () => {
    queryBuilder = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[workspaceRow], 1]),
    };
    workspacesRepository = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
      findOne: jest.fn().mockResolvedValue(workspaceRow),
      findOneBy: jest.fn().mockResolvedValue(workspaceRow),
      update: jest.fn(),
      query: jest
        .fn()
        .mockResolvedValue([{ id: 'ws-1', targetCount: 3, memberCount: 2 }]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminWorkspacesService,
        {
          provide: getRepositoryToken(Workspace),
          useValue: workspacesRepository,
        },
      ],
    }).compile();

    service = module.get(AdminWorkspacesService);
  });

  describe('getWorkspaces', () => {
    it('lists workspaces with owner and counts, without secrets', async () => {
      const result = await service.getWorkspaces(query({ page: 1, limit: 10 }));

      expect(queryBuilder.leftJoinAndSelect).toHaveBeenCalledWith(
        'workspace.owner',
        'owner',
      );
      expect(workspacesRepository.query).toHaveBeenCalledWith(
        expect.any(String),
        [['ws-1']],
      );
      expect(result.total).toBe(1);
      expect(result.data[0]).toEqual({
        id: 'ws-1',
        name: 'Acme',
        description: null,
        owner: {
          id: 'user-1',
          name: 'Jane',
          email: 'jane@example.com',
          image: null,
        },
        isAssetsDiscovery: true,
        isAutoEnableAssetAfterDiscovered: false,
        targetCount: 3,
        memberCount: 2,
        archivedAt: null,
        banned: null,
        banReason: null,
        banExpires: null,
        createdAt: workspaceRow.createdAt,
        updatedAt: workspaceRow.updatedAt,
      });
    });

    it('skips the counts query when the page is empty', async () => {
      queryBuilder.getManyAndCount.mockResolvedValue([[], 0]);

      const result = await service.getWorkspaces(query());

      expect(workspacesRepository.query).not.toHaveBeenCalled();
      expect(result.data).toEqual([]);
    });

    it('searches workspace name and owner name/email', async () => {
      await service.getWorkspaces(query({ search: ' acme ' }));

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        '(workspace.name ILIKE :search OR owner.name ILIKE :search OR owner.email ILIKE :search)',
        { search: '%acme%' },
      );
    });

    it.each([
      [true, 'workspace.archivedAt IS NOT NULL'],
      [false, 'workspace.archivedAt IS NULL'],
    ])('filters isArchived=%s', async (isArchived, condition) => {
      await service.getWorkspaces(query({ isArchived }));

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(condition);
    });

    it('falls back to createdAt for a column outside the allow-list', async () => {
      await service.getWorkspaces(
        query({ sortBy: 'dek', sortOrder: SortOrder.DESC }),
      );

      expect(queryBuilder.orderBy).toHaveBeenCalledWith(
        'workspace.createdAt',
        'DESC',
      );
    });
  });

  describe('getWorkspace', () => {
    it('returns the workspace with its owner and counts, without members', async () => {
      workspacesRepository.findOne.mockResolvedValue(workspaceRow);

      const result = await service.getWorkspace('ws-1');

      // Members are paginated through GET /admin/users?workspaceId=, so the
      // detail query must not load the whole membership.
      expect(workspacesRepository.findOne).toHaveBeenCalledWith({
        where: { id: 'ws-1' },
        relations: { owner: true },
      });
      expect(result).not.toHaveProperty('dek');
      expect(result).not.toHaveProperty('members');
      expect(result).toMatchObject({
        id: 'ws-1',
        owner: { id: 'user-1', email: 'jane@example.com' },
        targetCount: 3,
        memberCount: 2,
      });
    });

    it('throws NotFound for an unknown id', async () => {
      workspacesRepository.findOne.mockResolvedValue(null);

      await expect(service.getWorkspace('missing')).rejects.toBeInstanceOf(NotFoundError,
      );
    });
  });

  describe('updateWorkspace', () => {
    it('writes only the fields that were sent and returns the workspace', async () => {
      const result = await service.updateWorkspace('ws-1', {
        name: 'Renamed',
        isAssetsDiscovery: false,
      });

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        { name: 'Renamed', isAssetsDiscovery: false },
      );
      expect(result).toMatchObject({ id: 'ws-1' });
      expect(result).not.toHaveProperty('dek');
    });

    it('skips the write when nothing was sent', async () => {
      await service.updateWorkspace('ws-1', {});

      expect(workspacesRepository.update).not.toHaveBeenCalled();
    });

    it('throws NotFound before writing for an unknown id', async () => {
      workspacesRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.updateWorkspace('missing', { name: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(workspacesRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('setArchived', () => {
    it('archives an active workspace', async () => {
      await service.setArchived('ws-1', true);

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        { archivedAt: expect.any(Date) },
      );
    });

    it('restores an archived workspace', async () => {
      workspacesRepository.findOneBy.mockResolvedValue({
        ...workspaceRow,
        archivedAt: new Date('2026-02-01T00:00:00Z'),
      });

      await service.setArchived('ws-1', false);

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        { archivedAt: null },
      );
    });

    it('keeps the original archivedAt when already archived', async () => {
      workspacesRepository.findOneBy.mockResolvedValue({
        ...workspaceRow,
        archivedAt: new Date('2026-02-01T00:00:00Z'),
      });

      await service.setArchived('ws-1', true);

      expect(workspacesRepository.update).not.toHaveBeenCalled();
    });

    it('throws NotFound for an unknown id', async () => {
      workspacesRepository.findOneBy.mockResolvedValue(null);

      await expect(service.setArchived('missing', true)).rejects.toBeInstanceOf(NotFoundError,
      );
    });
  });

  describe('setBanned', () => {
    const bannedRow = {
      ...workspaceRow,
      banned: true,
      banReason: 'abuse',
      banExpires: null,
    } as unknown as Workspace;

    it('bans with the reason and no expiry when no duration is given', async () => {
      await service.setBanned('ws-1', { isBanned: true, banReason: 'abuse' });

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        { banned: true, banReason: 'abuse', banExpires: null },
      );
    });

    it('sets banExpires so the ban lasts at least banExpiresIn seconds', async () => {
      const before = Date.now();

      await service.setBanned('ws-1', {
        isBanned: true,
        banReason: 'abuse',
        banExpiresIn: 86_400,
      });

      // A `date` column: a YYYY-MM-DD string, never earlier than asked.
      const changes = workspacesRepository.update.mock.calls[0][1] as {
        banExpires: string;
      };
      expect(changes.banExpires).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(new Date(changes.banExpires).getTime()).toBeGreaterThanOrEqual(
        before + 86_400_000,
      );
    });

    it('does not let a short ban expire the moment it is written', async () => {
      await service.setBanned('ws-1', {
        isBanned: true,
        banReason: 'abuse',
        banExpiresIn: 60,
      });

      const changes = workspacesRepository.update.mock.calls[0][1] as {
        banExpires: string;
      };
      expect(new Date(changes.banExpires).getTime()).toBeGreaterThan(Date.now());
    });

    it('trims the reason', async () => {
      await service.setBanned('ws-1', { isBanned: true, banReason: '  abuse  ' });

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        expect.objectContaining({ banReason: 'abuse' }),
      );
    });

    it('rejects a ban without a reason', async () => {
      await expect(
        service.setBanned('ws-1', { isBanned: true, banReason: '   ' }),
      ).rejects.toBeInstanceOf(InvalidInputError);
      await expect(
        service.setBanned('ws-1', { isBanned: true }),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(workspacesRepository.update).not.toHaveBeenCalled();
    });

    it('keeps the original ban when already banned', async () => {
      workspacesRepository.findOneBy.mockResolvedValue(bannedRow);

      await service.setBanned('ws-1', { isBanned: true, banReason: 'other' });

      expect(workspacesRepository.update).not.toHaveBeenCalled();
    });

    it('bans again once the previous ban has expired', async () => {
      workspacesRepository.findOneBy.mockResolvedValue({
        ...bannedRow,
        banExpires: '2020-01-01',
      });

      await service.setBanned('ws-1', { isBanned: true, banReason: 'again' });

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        { banned: true, banReason: 'again', banExpires: null },
      );
    });

    it('unban clears banned, banReason and banExpires', async () => {
      workspacesRepository.findOneBy.mockResolvedValue(bannedRow);

      await service.setBanned('ws-1', { isBanned: false });

      expect(workspacesRepository.update).toHaveBeenCalledWith(
        { id: 'ws-1' },
        { banned: false, banReason: null, banExpires: null },
      );
    });

    it('unban of a workspace that is not banned writes nothing', async () => {
      await service.setBanned('ws-1', { isBanned: false });

      expect(workspacesRepository.update).not.toHaveBeenCalled();
    });

    it('throws NotFound for an unknown id', async () => {
      workspacesRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.setBanned('missing', { isBanned: true, banReason: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('getWorkspaces ban filter', () => {
    it('lists banned workspaces only for isBanned=true', async () => {
      await service.getWorkspaces(query({ isBanned: true }));

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'workspace.banned = true',
      );
    });

    it('lists unbanned workspaces for isBanned=false', async () => {
      await service.getWorkspaces(query({ isBanned: false }));

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        '(workspace.banned IS NULL OR workspace.banned = false)',
      );
    });
  });

  it('exposes the ban fields to the admin', async () => {
    workspacesRepository.findOne.mockResolvedValue({
      ...workspaceRow,
      banned: true,
      banReason: 'abuse',
      banExpires: null,
    });

    const dto = await service.getWorkspace('ws-1');

    expect(dto).toMatchObject({ banned: true, banReason: 'abuse', banExpires: null });
  });
});

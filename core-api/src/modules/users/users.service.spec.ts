import { NotificationType } from '@/common/enums/enum';
import { NotFoundError } from '@/common/errors/domain.errors';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { User } from '../auth/entities/user.entity';
import { UsersService } from './users.service';

describe('UsersService', () => {
  let service: UsersService;
  let mockUserRepository: Partial<Repository<User>>;

  let updateBuilder: {
    update: jest.Mock;
    set: jest.Mock;
    where: jest.Mock;
    setParameters: jest.Mock;
    execute: jest.Mock;
  };

  beforeEach(async () => {
    updateBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    mockUserRepository = {
      findOne: jest.fn(),
      save: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(updateBuilder),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: getRepositoryToken(User),
          useValue: mockUserRepository,
        },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('setInAppNotification', () => {
    const settingsExpression = (): string => {
      const [[values]] = updateBuilder.set.mock.calls as [
        [{ settings: () => string }],
      ];
      return values.settings();
    };

    it('writes the choice of one user in a single UPDATE, without reading first', async () => {
      await service.setInAppNotification(
        'user-1',
        NotificationType.ASSET_NEW_DETECT,
        false,
      );

      expect(updateBuilder.update).toHaveBeenCalledWith(User);
      expect(updateBuilder.where).toHaveBeenCalledWith({ id: 'user-1' });
      expect(updateBuilder.execute).toHaveBeenCalledTimes(1);
      expect(mockUserRepository.findOne).not.toHaveBeenCalled();
      expect(mockUserRepository.save).not.toHaveBeenCalled();
    });

    it('binds the type and value as parameters instead of writing them into the SQL', async () => {
      await service.setInAppNotification(
        'user-1',
        NotificationType.ASSET_NEW_DETECT,
        false,
      );

      expect(updateBuilder.setParameters).toHaveBeenCalledWith({
        notificationType: NotificationType.ASSET_NEW_DETECT,
        inApp: false,
      });
      const sql = settingsExpression();
      expect(sql).toContain(':notificationType');
      expect(sql).toContain(':inApp');
      expect(sql).not.toContain(NotificationType.ASSET_NEW_DETECT);
    });

    it('merges into the stored jsonb so other keys and types survive', async () => {
      await service.setInAppNotification(
        'user-1',
        NotificationType.ASSET_NEW_DETECT,
        true,
      );

      const sql = settingsExpression();
      // every level falls back to {} for SQL NULL, JSON null and missing keys
      expect(sql.match(/jsonb_typeof\(/g)).toHaveLength(3);
      expect(sql).toContain('||');
    });

    it('throws NotFoundError when no user was updated', async () => {
      updateBuilder.execute.mockResolvedValue({ affected: 0 });

      await expect(
        service.setInAppNotification(
          'missing',
          NotificationType.ASSET_NEW_DETECT,
          false,
        ),
      ).rejects.toThrow(NotFoundError);
    });
  });
});

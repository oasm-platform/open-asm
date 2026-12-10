import { ROLE_METADATA_KEY } from '@/common/constants/app.constants';
import { SortOrder } from '@/common/dtos/get-many-base.dto';
import { Role, WorkerScope } from '@/common/enums/enum';
import { NotFoundError } from '@/common/errors/domain.errors';
import type { UserContextPayload } from '@/common/interfaces/app.interface';
import type { RemoteExecuteSubscribeService } from '@/modules/workers/remote-execute-subscribe.service';
import type { WorkerJoinKeyService } from '@/modules/workers/worker-join-key.service';
import type { WorkersService } from '@/modules/workers/workers.service';
import { Reflector } from '@nestjs/core';
import { AdminWorkersController } from './admin-workers.controller';
import type { GetManyAdminWorkersDto } from './dto/admin-workers.dto';

const admin = { id: 'admin-1' } as UserContextPayload;
const joinKey = {
  id: 'gk-2',
  apiKey: 'secret-key',
  expiresInSeconds: 300,
  expiresAt: '2026-12-08T00:05:00.000Z',
};

describe('AdminWorkersController', () => {
  let workersService: {
    getWorkerList: jest.Mock;
    getWorkerById: jest.Mock;
    removeGlobalWorker: jest.Mock;
  };
  let joinKeys: {
    createGlobal: jest.Mock;
    rotateGlobal: jest.Mock;
    revokeGlobal: jest.Mock;
  };
  let subscriptions: { disconnectWorker: jest.Mock };
  let controller: AdminWorkersController;

  beforeEach(() => {
    workersService = {
      getWorkerList: jest.fn().mockResolvedValue({ data: [], total: 0 }),
      getWorkerById: jest.fn().mockResolvedValue({ id: 'w-1' }),
      removeGlobalWorker: jest
        .fn()
        .mockResolvedValue({ message: 'Worker removed' }),
    };
    joinKeys = {
      createGlobal: jest.fn().mockResolvedValue(joinKey),
      rotateGlobal: jest.fn().mockResolvedValue(joinKey),
      revokeGlobal: jest.fn().mockResolvedValue(undefined),
    };
    subscriptions = { disconnectWorker: jest.fn() };
    controller = new AdminWorkersController(
      workersService as unknown as WorkersService,
      joinKeys as unknown as WorkerJoinKeyService,
      subscriptions as unknown as RemoteExecuteSubscribeService,
    );
  });

  it('is restricted to platform admins', () => {
    expect(
      new Reflector().get<Role[]>(ROLE_METADATA_KEY, AdminWorkersController),
    ).toEqual([Role.ADMIN]);
  });

  it('getWorkers lists only cloud workers without a workspace', async () => {
    const query = {
      page: 2,
      limit: 20,
      sortBy: 'name',
      sortOrder: SortOrder.ASC,
      runMode: 'node',
    } as GetManyAdminWorkersDto;

    await controller.getWorkers(query);

    expect(workersService.getWorkerList).toHaveBeenCalledWith({
      ...query,
      scope: WorkerScope.CLOUD,
    });
    expect(workersService.getWorkerList.mock.calls[0][0]).not.toHaveProperty(
      'workspaceId',
    );
  });

  it('getWorkers maps sortBy through the allow-list and falls back to createdAt', async () => {
    await controller.getWorkers({ sortBy: 'token' } as GetManyAdminWorkersDto);
    await controller.getWorkers({
      sortBy: 'lastSeenAt',
    } as GetManyAdminWorkersDto);

    expect(workersService.getWorkerList.mock.calls[0][0].sortBy).toBe(
      'createdAt',
    );
    expect(workersService.getWorkerList.mock.calls[1][0].sortBy).toBe(
      'lastSeenAt',
    );
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'getWorkers falls back to createdAt for the inherited name %s',
    async (sortBy) => {
      await controller.getWorkers({ sortBy } as GetManyAdminWorkersDto);

      expect(workersService.getWorkerList.mock.calls[0][0].sortBy).toBe(
        'createdAt',
      );
    },
  );

  it('getWorker reads a worker as a global reader without a workspace', async () => {
    await expect(controller.getWorker('w-1')).resolves.toEqual({ id: 'w-1' });

    expect(workersService.getWorkerById).toHaveBeenCalledWith(
      'w-1',
      undefined,
      true,
    );
  });

  it('removeWorker removes the global worker, then drops its local agent stream', async () => {
    await expect(controller.removeWorker('w-1', admin)).resolves.toEqual({
      message: 'Worker removed',
    });

    expect(workersService.removeGlobalWorker).toHaveBeenCalledWith('w-1');
    expect(subscriptions.disconnectWorker).toHaveBeenCalledWith('w-1');
    expect(
      workersService.removeGlobalWorker.mock.invocationCallOrder[0],
    ).toBeLessThan(subscriptions.disconnectWorker.mock.invocationCallOrder[0]);
  });

  it('removeWorker leaves the stream alone when the worker is not found', async () => {
    workersService.removeGlobalWorker.mockRejectedValue(
      new NotFoundError('Worker not found'),
    );

    await expect(controller.removeWorker('w-1', admin)).rejects.toThrow(
      NotFoundError,
    );
    expect(subscriptions.disconnectWorker).not.toHaveBeenCalled();
  });

  it('createJoinKey issues a global key for the calling admin', async () => {
    await expect(controller.createJoinKey(admin)).resolves.toBe(joinKey);

    expect(joinKeys.createGlobal).toHaveBeenCalledWith('admin-1');
  });

  it('rotateJoinKey rotates the global key id for the calling admin', async () => {
    await expect(controller.rotateJoinKey('gk-1', admin)).resolves.toBe(
      joinKey,
    );

    expect(joinKeys.rotateGlobal).toHaveBeenCalledWith('admin-1', 'gk-1');
  });

  it('revokeJoinKey revokes the global key id and answers with a message', async () => {
    await expect(controller.revokeJoinKey('gk-1', admin)).resolves.toEqual({
      message: 'Join key revoked',
    });

    expect(joinKeys.revokeGlobal).toHaveBeenCalledWith('gk-1');
  });
});

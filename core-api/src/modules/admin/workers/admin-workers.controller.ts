import { UserContext } from '@/common/decorators/app.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { WorkerScope } from '@/common/enums/enum';
import { UserContextPayload } from '@/common/interfaces/app.interface';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import {
  GetWorkerResponseDto,
  WorkerJoinKeyResponseDto,
  WorkerListItemDto,
} from '@/modules/workers/dto/workers.dto';
import { RemoteExecuteSubscribeService } from '@/modules/workers/remote-execute-subscribe.service';
import { WorkerJoinKeyService } from '@/modules/workers/worker-join-key.service';
import { WorkersService } from '@/modules/workers/workers.service';
import {
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Admin } from '../admin.decorator';
import { GetManyAdminWorkersDto } from './dto/admin-workers.dto';
import { RequirePasswordConfirmation } from '@/common/decorators/require-password-confirmation.decorator';

/** Columns `GET /admin/workers` may sort by; anything else sorts by `createdAt`. */
const SORT_COLUMNS: Record<string, string> = {
  name: 'name',
  createdAt: 'createdAt',
  lastSeenAt: 'lastSeenAt',
};

/**
 * Global (cloud) workers, which run the jobs of every workspace. Admin routes
 * carry no workspace guard, so nothing here needs `X-Workspace-Id`.
 *
 * Global workers have no workspace, so these actions are not audit events
 * (the audit trail is per workspace); they are logged with the admin's id
 * instead, never with a key's value.
 */
@ApiTags('Admin')
@Controller('admin/workers')
@Admin()
export class AdminWorkersController {
  private readonly logger = new Logger(AdminWorkersController.name);

  constructor(
    private readonly workersService: WorkersService,
    private readonly workerJoinKeyService: WorkerJoinKeyService,
    private readonly remoteExecuteSubscribeService: RemoteExecuteSubscribeService,
  ) {}

  @Doc({
    summary: 'List global workers',
    description:
      'Lists the global (cloud) workers, online or not, with the same filters as GET /workers.',
    response: {
      serialization: GetManyResponseDto(WorkerListItemDto),
    },
  })
  @Get()
  getWorkers(@Query() query: GetManyAdminWorkersDto) {
    return this.workersService.getWorkerList({
      ...query,
      // Own keys only: `constructor` passes the identifier check but would
      // read Object.prototype.
      sortBy: Object.hasOwn(SORT_COLUMNS, query.sortBy)
        ? SORT_COLUMNS[query.sortBy]
        : 'createdAt',
      scope: WorkerScope.CLOUD,
    });
  }

  @Doc({
    summary: 'Create a global worker join key',
    description:
      'Issues a one-time API key a global worker joins with. It expires after a few minutes and is consumed by the first successful join; the `worker.joined` live event, pushed to the calling admin only, carries its id as `joinKeyId`.',
    response: {
      serialization: WorkerJoinKeyResponseDto,
    },
  })
  @RequirePasswordConfirmation()
  @Post('join-keys')
  async createJoinKey(
    @UserContext() user: UserContextPayload,
  ): Promise<WorkerJoinKeyResponseDto> {
    const key = await this.workerJoinKeyService.createGlobal(user.id);
    this.logger.log(`Global join key ${key.id} issued by admin ${user.id}`);
    return key;
  }

  @Doc({
    summary: 'Rotate a global worker join key',
    description:
      'Deletes the global join key `id` and issues a new one. An already expired or used key is simply replaced.',
    response: {
      serialization: WorkerJoinKeyResponseDto,
    },
  })
  @RequirePasswordConfirmation()
  @Post('join-keys/:id/rotate')
  async rotateJoinKey(
    @Param('id', ParseUUIDPipe) id: string,
    @UserContext() user: UserContextPayload,
  ): Promise<WorkerJoinKeyResponseDto> {
    const key = await this.workerJoinKeyService.rotateGlobal(user.id, id);
    this.logger.log(
      `Global join key ${id} rotated to ${key.id} by admin ${user.id}`,
    );
    return key;
  }

  @Doc({
    summary: 'Revoke a global worker join key',
    description:
      'Deletes the global join key `id` before it expires, e.g. when the connect dialog closes.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
  })
  @RequirePasswordConfirmation()
  @Delete('join-keys/:id')
  async revokeJoinKey(
    @Param('id', ParseUUIDPipe) id: string,
    @UserContext() user: UserContextPayload,
  ): Promise<DefaultMessageResponseDto> {
    await this.workerJoinKeyService.revokeGlobal(id);
    this.logger.log(`Global join key ${id} revoked by admin ${user.id}`);
    return { message: 'Join key revoked' };
  }

  @Doc({
    summary: 'Get a global worker',
    description:
      'Returns a global worker with its connected tools. A workspace worker answers 404.',
    response: {
      serialization: GetWorkerResponseDto,
    },
  })
  @Get(':id')
  getWorker(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<GetWorkerResponseDto> {
    return this.workersService.getWorkerById(id, undefined, true);
  }

  @Doc({
    summary: 'Remove a global worker',
    description:
      'Removes a global worker and revokes its token: its running jobs go back to the queue, and it can only join again with a new join key. Offline global workers are kept until removed.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
  })
  @RequirePasswordConfirmation()
  @Delete(':id')
  async removeWorker(
    @Param('id', ParseUUIDPipe) id: string,
    @UserContext() user: UserContextPayload,
  ): Promise<DefaultMessageResponseDto> {
    const result = await this.workersService.removeGlobalWorker(id);
    this.remoteExecuteSubscribeService.disconnectWorker(id);
    this.logger.log(`Global worker ${id} removed by admin ${user.id}`);
    return result;
  }
}
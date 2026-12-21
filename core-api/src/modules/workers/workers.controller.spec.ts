import {
  AGENT_SANDBOX_HEADER,
  REMOTE_EXECUTE_KEEPALIVE_HEADER,
  WORKER_TOKEN_HEADER,
} from '@/common/constants/app.constants';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Role, WorkerScope, WorkerType } from '@/common/enums/enum';
import type { UserContextPayload } from '@/common/interfaces/app.interface';
import { Metadata } from '@grpc/grpc-js';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { RpcException } from '@nestjs/microservices';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { lastValueFrom, toArray } from 'rxjs';
import { GrpcWorkerTokenGuard } from '@/common/guards/grpc-worker-token.guard';
import {
  PUBLISH_EVENT_KEY,
  type PublishEventConfig,
} from '../event-bridge/publishing/publish-event.decorator';
import type { GetManyWorkersDto } from './dto/workers.dto';
import { RemoteExecuteSubscribeService } from './remote-execute-subscribe.service';
import { WorkersController } from './workers.controller';

describe('WorkersController workspace permission guards', () => {
  const reflector = new Reflector();

  const cases: Array<[string, string, string[]]> = [
    ['getWorkers', 'GET /', ['worker.read']],
    ['removeWorker', 'DELETE /:id', ['worker.write']],
    ['createJoinKey', 'POST /join-keys', ['worker.write']],
    ['rotateJoinKey', 'POST /join-keys/:id/rotate', ['worker.write']],
    ['revokeJoinKey', 'DELETE /join-keys/:id', ['worker.write']],
  ];

  it.each(cases)('%s (%s) requires %j', (method, route, keys) => {
    const handler = (WorkersController.prototype as Record<string, unknown>)[
      method
    ] as object;
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handler,
      WorkersController,
    ]);
    expect(required).toEqual(keys);
  });
});

describe('WorkersController removeWorker', () => {
  const workspaceId = '22222222-2222-4222-8222-222222222222';
  const workerId = '44444444-4444-4444-8444-444444444444';

  it('is audited as worker.removed with the route id', () => {
    const config = new Reflector().get<PublishEventConfig & { event: unknown }>(
      PUBLISH_EVENT_KEY,
      WorkersController.prototype.removeWorker,
    );

    expect(config).toEqual(
      expect.objectContaining({
        event: expect.objectContaining({ name: 'worker.removed' }),
        resourceIdFromRoute: true,
      }),
    );
  });

  it('removes the worker of the caller workspace, then drops its local agent stream', async () => {
    const workersService = {
      removeWorker: jest.fn().mockResolvedValue({ message: 'Worker removed' }),
    };
    const remoteExecuteSubscribeService = { disconnectWorker: jest.fn() };
    const controller = new WorkersController(
      workersService as never,
      remoteExecuteSubscribeService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.removeWorker(workerId, workspaceId)).resolves.toEqual({
      message: 'Worker removed',
    });

    expect(workersService.removeWorker).toHaveBeenCalledWith(workerId, workspaceId);
    expect(remoteExecuteSubscribeService.disconnectWorker).toHaveBeenCalledWith(
      workerId,
    );
  });

  it('leaves the stream alone when the worker is not found', async () => {
    const workersService = {
      removeWorker: jest.fn().mockRejectedValue(new Error('Worker not found')),
    };
    const remoteExecuteSubscribeService = { disconnectWorker: jest.fn() };
    const controller = new WorkersController(
      workersService as never,
      remoteExecuteSubscribeService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.removeWorker(workerId, workspaceId)).rejects.toThrow(
      'Worker not found',
    );
    expect(remoteExecuteSubscribeService.disconnectWorker).not.toHaveBeenCalled();
  });
});

describe('WorkersController global worker access', () => {
  const workspaceId = '22222222-2222-4222-8222-222222222222';
  const query = { page: 1, limit: 10 } as GetManyWorkersDto;
  const admin = { role: Role.ADMIN } as UserContextPayload;
  const member = { role: Role.USER } as UserContextPayload;

  const setup = () => {
    const workersService = {
      getWorkerList: jest.fn().mockResolvedValue({ data: [] }),
      getWorkerById: jest.fn().mockResolvedValue({}),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { controller, workersService };
  };

  it('rejects a non-admin asking for global workers', () => {
    const { controller, workersService } = setup();

    expect(() =>
      controller.getWorkers(
        { ...query, scope: WorkerScope.CLOUD },
        workspaceId,
        member,
      ),
    ).toThrow(ForbiddenException);
    expect(workersService.getWorkerList).not.toHaveBeenCalled();
  });

  it("pins a non-admin's list to their own workspace", async () => {
    const { controller, workersService } = setup();

    await controller.getWorkers(
      {
        ...query,
        workspaceId: '33333333-3333-4333-8333-333333333333',
        enabledAgentMode: true,
      },
      workspaceId,
      member,
    );

    expect(workersService.getWorkerList).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId,
        scope: WorkerScope.WORKSPACE,
      }),
    );
  });

  it('lets an admin list global workers', async () => {
    const { controller, workersService } = setup();

    await controller.getWorkers(
      { ...query, scope: WorkerScope.CLOUD },
      workspaceId,
      admin,
    );

    expect(workersService.getWorkerList).toHaveBeenCalledWith(
      expect.objectContaining({ scope: WorkerScope.CLOUD }),
    );
  });

  it.each([
    [admin, true],
    [member, false],
  ])('reads a worker with canReadGlobal for %j', async (user, expected) => {
    const { controller, workersService } = setup();

    await controller.getWorkerById('w-1', workspaceId, user);

    expect(workersService.getWorkerById).toHaveBeenCalledWith(
      'w-1',
      workspaceId,
      expected,
    );
  });
});

describe('WorkersController.grpcGetManifest', () => {
  it('returns an empty initCommands array (nuclei template updates temporarily disabled)', () => {
    const controller = new WorkersController(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    expect(controller.grpcGetManifest()).toEqual({ initCommands: [] });
  });
});

describe('WorkersController.grpcWorkerTelemetry', () => {
  it('authenticates metadata and records telemetry for the resolved worker', async () => {
    const worker = { id: 'worker-1', token: 'secret-token' };
    const telemetryService = {
      record: jest.fn().mockResolvedValue({
        acceptedSequence: '42',
        receivedAt: '2026-09-24T08:30:00.000Z',
        workerId: worker.id,
        nextReportAfterMs: 10_000,
      }),
    };
    const workerContext = {
      getWorker: jest.fn().mockReturnValue(worker),
    };
    const controller = new WorkersController(
      {} as never,
      {} as never,
      workerContext as never,
      {} as never,
      telemetryService as never,
    );
    const metadata = new Metadata();
    metadata.set(WORKER_TOKEN_HEADER, worker.token);
    const request = {
      schemaVersion: 1,
      instanceId: 'instance-1',
      sequence: '42',
      state: 'WORKER_RUNTIME_STATE_READY',
    };

    await expect(
      controller.grpcWorkerTelemetry(request, metadata),
    ).resolves.toEqual({
      acceptedSequence: '42',
      receivedAt: { seconds: '1790238600', nanos: 0 },
      workerId: worker.id,
      nextReportAfterMs: 10_000,
    });
    expect(workerContext.getWorker).toHaveBeenCalledWith(worker.token);
    expect(telemetryService.record).toHaveBeenCalledWith(worker, request);
  });
});

describe('WorkersController remote execute', () => {
  const ownWorker = {
    id: 'w-own',
    token: 'token-own',
    workspaceId: 'ws-1',
    scope: WorkerScope.WORKSPACE,
    type: WorkerType.BUILT_IN,
  };
  const otherWorker = {
    id: 'w-other',
    token: 'token-other',
    workspaceId: 'ws-2',
    scope: WorkerScope.WORKSPACE,
    type: WorkerType.BUILT_IN,
  };
  const workers: Record<string, unknown> = {
    [ownWorker.token]: ownWorker,
    [otherWorker.token]: otherWorker,
  };

  const metadataFor = (token: string, extra: Record<string, string> = {}) => {
    const metadata = new Metadata();
    metadata.set(WORKER_TOKEN_HEADER, token);
    for (const [key, value] of Object.entries(extra)) metadata.set(key, value);
    return metadata;
  };

  const build = () => {
    const workersService = {
      enableAgentMode: jest.fn().mockResolvedValue(undefined),
      setAgentMode: jest.fn().mockResolvedValue(undefined),
      handleRemoteExecuteResult: jest.fn().mockResolvedValue(undefined),
    };
    const subscribeService = new RemoteExecuteSubscribeService(
      workersService as never,
      {} as never,
      { publish: jest.fn().mockResolvedValue(1) } as never,
      {} as never,
    );
    const workerContext = {
      getWorker: jest.fn((token: string) => workers[token]),
    };
    const controller = new WorkersController(
      workersService as never,
      subscribeService,
      workerContext as never,
      {} as never,
      {} as never,
    );
    return { controller, subscribeService, workersService };
  };

  const result = (sessionId: string) => ({
    id: 'r1',
    sessionId,
    type: 1,
    data: Buffer.from('out'),
    exitCode: 0,
  });

  it('registers the subscribing worker with its sandbox and keepalive headers', () => {
    const { controller, subscribeService } = build();
    const register = jest.spyOn(subscribeService, 'registerWorker');

    const own = controller
      .grpcRemoteExecuteSubscribe(
        {},
        metadataFor(ownWorker.token, {
          [AGENT_SANDBOX_HEADER]: '1',
          [REMOTE_EXECUTE_KEEPALIVE_HEADER]: '1',
        }),
      )
      .subscribe();
    controller
      .grpcRemoteExecuteSubscribe({}, metadataFor(otherWorker.token))
      .subscribe();

    expect(register).toHaveBeenNthCalledWith(1, ownWorker, {
      sandboxed: true,
      keepalive: true,
    });
    expect(register).toHaveBeenNthCalledWith(2, otherWorker, {
      sandboxed: false,
      keepalive: false,
    });
    // stops the keepalive interval
    own.unsubscribe();
  });

  it('drops a result from a worker the session was not assigned to', async () => {
    const { controller, subscribeService, workersService } = build();
    controller
      .grpcRemoteExecuteSubscribe({}, metadataFor(ownWorker.token))
      .subscribe();
    subscribeService.pushCommand(ownWorker.id, 's1', 'id');

    await expect(
      controller.grpcRemoteExecuteResult(
        result('s1'),
        metadataFor(otherWorker.token),
      ),
    ).resolves.toMatchObject({ success: false });
    expect(workersService.handleRemoteExecuteResult).not.toHaveBeenCalled();

    await expect(
      controller.grpcRemoteExecuteResult(
        result('s1'),
        metadataFor(ownWorker.token),
      ),
    ).resolves.toMatchObject({ success: true });
    expect(workersService.handleRemoteExecuteResult).toHaveBeenCalledTimes(1);
  });

  it('accepts a result for a session with no recorded push', async () => {
    const { controller, workersService } = build();

    await expect(
      controller.grpcRemoteExecuteResult(
        result('s-unknown'),
        metadataFor(otherWorker.token),
      ),
    ).resolves.toMatchObject({ success: true });
    expect(workersService.handleRemoteExecuteResult).toHaveBeenCalledTimes(1);
  });
});

describe('WorkersController.grpcJoin', () => {
  const originalTrustedProxies = process.env.TRUSTED_PROXIES;
  afterEach(() => {
    if (originalTrustedProxies === undefined) delete process.env.TRUSTED_PROXIES;
    else process.env.TRUSTED_PROXIES = originalTrustedProxies;
  });

  const join = async (peer: string, forwardedFor?: string) => {
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
      preinstalledConnectorImages: jest.fn().mockReturnValue([]),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const metadata = new Metadata();
    if (forwardedFor) metadata.set('x-forwarded-for', forwardedFor);

    await controller.grpcJoin({ apiKey: 'key' }, metadata, {
      getPeer: () => peer,
    });
    return (workersService.join.mock.calls[0][0] as { ipAddress?: string })
      .ipAddress;
  };

  it('stores the direct peer address without its port', async () => {
    delete process.env.TRUSTED_PROXIES;
    await expect(join('203.0.113.7:51234')).resolves.toBe('203.0.113.7');
    await expect(join('[2001:db8::1]:51234')).resolves.toBe('2001:db8::1');
  });

  it('ignores X-Forwarded-For unless the peer is a trusted proxy', async () => {
    delete process.env.TRUSTED_PROXIES;
    await expect(join('172.19.0.5:443', '203.0.113.7')).resolves.toBe(
      '172.19.0.5',
    );
  });

  it('takes the worker address forwarded by a trusted proxy', async () => {
    process.env.TRUSTED_PROXIES = '172.16.0.0/12';
    await expect(
      join('172.19.0.5:443', '203.0.113.7, 172.19.0.7'),
    ).resolves.toBe('203.0.113.7');
  });

  it('hands the jobs the worker still runs to the rejoin', async () => {
    // Given
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
      preinstalledConnectorImages: jest.fn().mockReturnValue([]),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    // When
    await controller.grpcJoin(
      { apiKey: 'key', token: 't-1', runningJobIds: ['job-a', 'job-b'] },
      new Metadata(),
      { getPeer: () => '203.0.113.7:1' },
    );

    // Then
    expect(workersService.join).toHaveBeenCalledWith(expect.anything(), {
      runningJobIds: ['job-a', 'job-b'],
    });
  });

  it('passes the reported upstream proxy capability to the join', async () => {
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
      preinstalledConnectorImages: jest.fn().mockReturnValue([]),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await controller.grpcJoin(
      {
        apiKey: 'key',
        upstreamProxy: true,
        structuredConnectorData: true,
        singleDataFromFindings: true,
        obscuraBrowser: true,
      },
      new Metadata(),
      { getPeer: () => '203.0.113.7:1' },
    );

    expect(workersService.join).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamProxy: true,
        structuredConnectorData: true,
        singleDataFromFindings: true,
        obscuraBrowser: true,
      }),
      expect.anything(),
    );
  });
  it('hands the worker the preinstalled connector images to pre-pull', async () => {
    const images = ['mirror.example.com/oasm/connector-httpx:1.7.1'];
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
      preinstalledConnectorImages: jest.fn().mockReturnValue(images),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(
      controller.grpcJoin({ apiKey: 'key' }, new Metadata(), { getPeer: () => '203.0.113.7:1' }),
    ).resolves.toEqual({ workerId: 'w-1', workerToken: 't-1', preinstalledImages: images });
  });
});

describe('WorkersController.join (HTTP)', () => {
  it('never takes the upstream proxy capability from an HTTP join', async () => {
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await controller.join({ apiKey: 'key', upstreamProxy: true });

    const [dto] = workersService.join.mock.calls[0] as [{ upstreamProxy?: boolean }];
    expect(dto.upstreamProxy).toBeUndefined();
  });

  // The capability is a promise about the gRPC worker's result format.
  it('never takes the structured connector data capability from an HTTP join', async () => {
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await controller.join({ apiKey: 'key', structuredConnectorData: true });

    const [dto] = workersService.join.mock.calls[0] as [{ structuredConnectorData?: boolean }];
    expect(dto.structuredConnectorData).toBeUndefined();
  });

  it('never takes the single data from findings capability from an HTTP join', async () => {
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await controller.join({ apiKey: 'key', singleDataFromFindings: true });

    const [dto] = workersService.join.mock.calls[0] as [{ singleDataFromFindings?: boolean }];
    expect(dto.singleDataFromFindings).toBeUndefined();
  });

  it('never takes the obscura browser capability from an HTTP join', async () => {
    const workersService = {
      join: jest.fn().mockResolvedValue({ id: 'w-1', token: 't-1' }),
    };
    const controller = new WorkersController(
      workersService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await controller.join({ apiKey: 'key', obscuraBrowser: true });

    const [dto] = workersService.join.mock.calls[0] as [{ obscuraBrowser?: boolean }];
    expect(dto.obscuraBrowser).toBeUndefined();
  });
});

describe('WorkersController tool archive gRPC', () => {
  const controller = new WorkersController(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'oasm-archive-'));
    mkdirSync(join(root, 'public/archived/linux_amd64'), { recursive: true });
    writeFileSync(join(root, 'public/archived/linux_amd64/tool.zip'), 'zip-bytes');
    writeFileSync(join(root, '.env'), 'ENCRYPTION_KEYS=secret');
    jest.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([GUARDS_METADATA])('requires a worker token on Storage and BuiltinToolRegistry', (key) => {
    for (const method of ['grpcStorage', 'grpcBuiltinToolRegistry'] as const) {
      const handler = WorkersController.prototype[method];
      expect(Reflect.getMetadata(key, handler)).toContain(GrpcWorkerTokenGuard);
    }
  });

  it('streams a file from the tool archive', async () => {
    const chunks = await lastValueFrom(
      controller.grpcStorage({ path: 'static/archived/linux_amd64/tool.zip' }).pipe(toArray()),
    );
    expect(Buffer.concat(chunks.map((c) => c.chunk)).toString()).toBe('zip-bytes');
    expect(chunks.at(-1)?.eof).toBe(true);
  });

  it.each([
    '.env',
    'static/../.env',
    'static/archived/../../.env',
    '../../etc/passwd',
    '/etc/passwd',
    'public/archived',
  ])('refuses %p outside the tool archive', async (path) => {
    await expect(lastValueFrom(controller.grpcStorage({ path }))).rejects.toThrow(
      RpcException,
    );
  });

  it('lists only the requested platform archive', async () => {
    await expect(
      controller.grpcBuiltinToolRegistry({ os: 'linux', arch: 'amd64' }),
    ).resolves.toEqual({ toolPaths: ['static/archived/linux_amd64/tool.zip'] });
    await expect(
      // `.._../..` resolves to public/ and would list the archive's parent.
      controller.grpcBuiltinToolRegistry({ os: '..', arch: '../..' }),
    ).resolves.toEqual({ toolPaths: [] });
  });
});

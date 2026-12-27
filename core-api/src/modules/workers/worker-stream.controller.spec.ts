import { WorkerScope } from '@/common/enums/enum';
import { Metadata } from '@grpc/grpc-js';
import { Test } from '@nestjs/testing';
import { Subject, firstValueFrom, of, throwError } from 'rxjs';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WorkerInstance } from './entities/worker.entity';
import {
  MAX_EARLY_FRAMES,
  WorkerStreamController,
} from './worker-stream.controller';
import { WorkerStreamRegistry } from './worker-stream-registry.service';

describe('WorkerStreamController', () => {
  const TOKEN = 'worker-token-value';

  let controller: WorkerStreamController;
  let registry: {
    register: jest.Mock;
    unregister: jest.Mock;
    replaySupersededCancels: jest.Mock;
  };
  let findWorker: jest.Mock;

  const metadataWithToken = () => {
    const metadata = new Metadata();
    metadata.set('worker-token', TOKEN);
    return metadata;
  };

  const validWorker = {
    id: 'worker-1',
    token: TOKEN,
    workspaceId: 'ws-1',
    scope: WorkerScope.WORKSPACE,
  } as WorkerInstance;

  beforeEach(async () => {
    registry = {
      register: jest.fn(),
      unregister: jest.fn(),
      replaySupersededCancels: jest.fn(),
    };
    findWorker = jest.fn().mockResolvedValue(validWorker);

    const module = await Test.createTestingModule({
      controllers: [WorkerStreamController],
      providers: [
        { provide: WorkerStreamRegistry, useValue: registry },
        { provide: getRepositoryToken(WorkerInstance), useValue: { findOne: findWorker } },
      ],
    }).compile();

    controller = module.get(WorkerStreamController);
  });

  it('rejects a stream without a valid worker token', async () => {
    const outbound$ = controller.connect(of({}), new Metadata());

    await expect(firstValueFrom(outbound$)).rejects.toThrow(
      'Invalid worker token',
    );
    expect(registry.register).not.toHaveBeenCalled();
  });

  it('delivers an auth error raised before the subscription', async () => {
    const outbound$ = controller.connect(of({}), new Metadata());
    await new Promise((resolve) => setImmediate(resolve));

    await expect(firstValueFrom(outbound$)).rejects.toThrow(
      'Invalid worker token',
    );
  });

  it('answers the register handshake and tracks the stream', async () => {
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());

    const received: Record<string, unknown>[] = [];
    outbound$.subscribe((value) => received.push(value));
    // The register frame may be emitted before authentication resolves, so it is
    // queued and replayed — the response must still arrive.
    inbound$.next({ register: { apiKey: 'k' } });
    inbound$.next({ heartbeat: { sequence: 1 } });
    await new Promise((resolve) => setImmediate(resolve));

    expect(received[0]).toEqual({
      registerResp: expect.objectContaining({ workerId: 'worker-1', accepted: true }),
    });
    // The owner scopes which jobs-available hints reach this stream.
    expect(registry.register).toHaveBeenCalledWith('worker-1', expect.anything(), {
      workspaceId: 'ws-1',
      scope: WorkerScope.WORKSPACE,
    });

    // The heartbeat that arrived before authentication is not lost.
    expect(received[1]).toEqual({
      heartbeatAck: expect.objectContaining({ workerId: 'worker-1' }),
    });
  });

  it.each(['before', 'after'])(
    'asks for superseded cancels when a worker declares run generations %s authentication',
    async (when) => {
      const inbound$ = new Subject<Record<string, unknown>>();
      const outbound$ = controller.connect(inbound$, metadataWithToken());
      outbound$.subscribe({ error: () => undefined });
      if (when === 'after') {
        await new Promise((resolve) => setImmediate(resolve));
      }

      inbound$.next({ register: { runGeneration: true } });
      await new Promise((resolve) => setImmediate(resolve));

      // For the stream `register` tracks, after it is tracked.
      expect(registry.replaySupersededCancels).toHaveBeenCalledWith(
        'worker-1',
        registry.register.mock.calls[0][1],
      );
      expect(registry.register.mock.invocationCallOrder[0]).toBeLessThan(
        registry.replaySupersededCancels.mock.invocationCallOrder[0],
      );
    },
  );

  it('asks for none when the worker does not declare run generations', async () => {
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());
    outbound$.subscribe({ error: () => undefined });

    inbound$.next({ register: {} });
    await new Promise((resolve) => setImmediate(resolve));

    expect(registry.replaySupersededCancels).not.toHaveBeenCalled();
  });

  it('delivers frames produced before the subscription once, in order', async () => {
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());
    inbound$.next({ register: {} });
    inbound$.next({ heartbeat: { sequence: 1 } });
    // Let authentication resolve so both answers exist before anyone subscribes.
    await new Promise((resolve) => setImmediate(resolve));

    const received: Record<string, unknown>[] = [];
    outbound$.subscribe((value) => received.push(value));

    expect(received.map((frame) => Object.keys(frame)[0])).toEqual([
      'registerResp',
      'heartbeatAck',
    ]);
  });

  it('does not retain frames once the stream has a subscriber', async () => {
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());
    const first: Record<string, unknown>[] = [];
    outbound$.subscribe((value) => first.push(value));

    inbound$.next({ register: {} });
    await new Promise((resolve) => setImmediate(resolve));
    inbound$.next({ heartbeat: { sequence: 1 } });
    expect(first).toHaveLength(2);

    // A long-lived stream must not keep every frame it ever sent in memory.
    const late: Record<string, unknown>[] = [];
    outbound$.subscribe((value) => late.push(value));
    expect(late).toEqual([]);
  });

  it('unregisters the stream when the worker disconnects', async () => {
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());
    outbound$.subscribe({ error: () => undefined, complete: () => undefined });

    inbound$.next({ register: {} });
    await Promise.resolve();
    inbound$.complete();

    expect(registry.unregister).toHaveBeenCalledWith(
      'worker-1',
      expect.anything(),
    );
  });

  it('unregisters the stream when the inbound source errors', async () => {
    // A registered dead subject would keep taking cancels and hints.
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());
    outbound$.subscribe({ error: () => undefined });
    inbound$.next({ register: {} });
    await new Promise((resolve) => setImmediate(resolve));

    inbound$.error(new Error('transport gone'));

    expect(registry.unregister).toHaveBeenCalledWith('worker-1', expect.anything());
  });

  it('holds at most MAX_EARLY_FRAMES before the first subscriber', async () => {
    const warn = jest.spyOn(controller['logger'], 'warn').mockImplementation();
    const inbound$ = new Subject<Record<string, unknown>>();
    const outbound$ = controller.connect(inbound$, metadataWithToken());
    inbound$.next({ register: {} });
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < MAX_EARLY_FRAMES + 50; i++) {
      inbound$.next({ heartbeat: { sequence: i } });
    }

    const received: Record<string, unknown>[] = [];
    outbound$.subscribe((value) => received.push(value));

    expect(received).toHaveLength(MAX_EARLY_FRAMES);
    expect(received[0]).toEqual({ registerResp: expect.anything() });
    // One warning per stream, not one per dropped frame.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('surfaces an authentication lookup failure to the stream', async () => {
    findWorker.mockRejectedValueOnce(new Error('db down'));
    const outbound$ = controller.connect(of({}), metadataWithToken());

    await expect(firstValueFrom(outbound$)).rejects.toThrow('db down');
  });

  it('fails the stream when the inbound source errors', async () => {
    const outbound$ = controller.connect(
      throwError(() => new Error('transport gone')),
      metadataWithToken(),
    );

    await expect(firstValueFrom(outbound$)).rejects.toThrow('transport gone');
  });
});

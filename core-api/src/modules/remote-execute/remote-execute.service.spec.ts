import { ServiceUnavailableException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { RedisService } from '@/services/redis/redis.service';
import {
  REMOTE_EXECUTE_ACCEPTED,
  RemoteExecuteSubscribeService,
} from '@/modules/workers/remote-execute-subscribe.service';
import {
  BROWSER_CALL_TIMEOUT_MESSAGE,
  BROWSER_CALL_TIMEOUT_MS,
  BROWSER_NOT_DELIVERED_MESSAGE,
  BrowserCallError,
  RemoteExecuteService,
} from './remote-execute.service';

type SubscribeCallback = (channel: string, message: string) => void;

describe('RemoteExecuteService', () => {
  let service: RemoteExecuteService;
  let mockRedisService: {
    subscribe: jest.Mock;
    unsubscribe: jest.Mock;
  };
  let mockRemoteExecuteSubscribeService: {
    pushCommandWithConversation: jest.Mock;
    pushToolRun: jest.Mock;
    pushCancelToolRun: jest.Mock;
    removeSession: jest.Mock;
    pickConversationWorker: jest.Mock;
    claimConversationPin: jest.Mock;
    yieldIfHeldElsewhere: jest.Mock;
    findConversationPin: jest.Mock;
    workerSupportsBrowser: jest.Mock;
    pushBrowserCall: jest.Mock;
    forwardBrowserCall: jest.Mock;
    abandonForwardedBrowserCall: jest.Mock;
    pushBrowserClose: jest.Mock;
  };

  beforeEach(async () => {
    mockRedisService = {
      subscribe: jest.fn().mockResolvedValue(undefined),
      unsubscribe: jest.fn().mockResolvedValue(undefined),
    };

    mockRemoteExecuteSubscribeService = {
      pushCommandWithConversation: jest.fn(),
      pushToolRun: jest.fn(),
      pushCancelToolRun: jest.fn(),
      removeSession: jest.fn(),
      pickConversationWorker: jest.fn(),
      findConversationPin: jest.fn(),
      claimConversationPin: jest.fn().mockResolvedValue(true),
      yieldIfHeldElsewhere: jest.fn().mockResolvedValue(false),
      workerSupportsBrowser: jest.fn(),
      pushBrowserCall: jest.fn(),
      forwardBrowserCall: jest.fn(),
      abandonForwardedBrowserCall: jest.fn().mockResolvedValue(true),
      pushBrowserClose: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RemoteExecuteService,
        { provide: RedisService, useValue: mockRedisService },
        {
          provide: RemoteExecuteSubscribeService,
          useValue: mockRemoteExecuteSubscribeService,
        },
      ],
    }).compile();

    service = module.get<RemoteExecuteService>(RemoteExecuteService);
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ---------------------------------------------------------------------------
  // constructor
  // ---------------------------------------------------------------------------
  describe('constructor', () => {
    it('should be defined', () => {
      expect(service).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // normalizeEventType (private static, accessed via bracket notation)
  // ---------------------------------------------------------------------------
  describe('normalizeEventType', () => {
    const normalizeEventType = (RemoteExecuteService as any)
      .normalizeEventType as (raw: string | number) => number;

    it('should pass through known number values without modification', () => {
      expect(normalizeEventType(1)).toBe(1);
      expect(normalizeEventType(2)).toBe(2);
      expect(normalizeEventType(3)).toBe(3);
      expect(normalizeEventType(4)).toBe(4);
      expect(normalizeEventType(5)).toBe(5);
    });

    it('should map the image event by name and number', () => {
      expect(normalizeEventType('REMOTE_EXECUTE_RESULT_IMAGE')).toBe(5);
      expect(normalizeEventType('5')).toBe(5);
    });

    it('should return null for unknown numeric values', () => {
      expect(normalizeEventType(99)).toBeNull();
      expect(normalizeEventType(0)).toBeNull();
      expect(normalizeEventType(-1)).toBeNull();
    });

    it('should map string names to correct ResultEventType enum values', () => {
      expect(normalizeEventType('REMOTE_EXECUTE_RESULT_STDOUT')).toBe(1);
      expect(normalizeEventType('REMOTE_EXECUTE_RESULT_STDERR')).toBe(2);
      expect(normalizeEventType('REMOTE_EXECUTE_RESULT_EXIT')).toBe(3);
      expect(normalizeEventType('REMOTE_EXECUTE_RESULT_ERROR')).toBe(4);
    });

    it('should map stringified numbers to correct enum values', () => {
      expect(normalizeEventType('1')).toBe(1);
      expect(normalizeEventType('2')).toBe(2);
      expect(normalizeEventType('3')).toBe(3);
      expect(normalizeEventType('4')).toBe(4);
    });

    it('should return null for unknown string values', () => {
      expect(normalizeEventType('UNKNOWN_TYPE')).toBeNull();
      expect(normalizeEventType('')).toBeNull();
      expect(normalizeEventType('some-random-value')).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // waitForResult
  // ---------------------------------------------------------------------------
  describe('waitForResult', () => {
    const testCommand = 'whoami';
    const testSessionId = 'session-abc';
    const testConversationId = 'conv-123';
    const testWorkspaceId = 'ws-1';
    const channel = `remote-execute:results:${testSessionId}`;

    function setupCapturedSubscribe() {
      let capturedCb: SubscribeCallback;
      mockRedisService.subscribe.mockImplementation(
        (_ch: string, cb: SubscribeCallback) => {
          capturedCb = cb;
          return Promise.resolve();
        },
      );
      return {
        getCallback: () => capturedCb!,
      };
    }

    function fireMessage(
      cb: SubscribeCallback,
      ch: string,
      type: string | number,
      data: string,
      exitCode = 0,
      id = 'cmd-1',
      sessionId = testSessionId,
    ) {
      cb(ch, JSON.stringify({ id, sessionId, type, data, exitCode }));
    }

    function setupPushSuccess() {
      mockRemoteExecuteSubscribeService.pushCommandWithConversation.mockResolvedValue(
        {
          id: 'cmd-1',
          workerId: 'worker-1',
          sessionId: testSessionId,
          command: testCommand,
          type: 2,
        },
      );
    }

    // ------------------------------------------------------------------
    // Happy path
    // ------------------------------------------------------------------
    it('should collect STDOUT and return result on EXIT', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(
        cb,
        channel,
        'REMOTE_EXECUTE_RESULT_STDOUT',
        'output line 1\n',
      );
      fireMessage(
        cb,
        channel,
        'REMOTE_EXECUTE_RESULT_STDOUT',
        'output line 2\n',
      );
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('output line 1\noutput line 2\n');
      expect(result.stderr).toBe('');
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.id).toBe('cmd-1');
      expect(result.workerId).toBe('worker-1');
      expect(result.error).toBeNull();
      expect(result).not.toHaveProperty('image');
    });

    it('hands beforePush to the push', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();
      const beforePush = jest.fn().mockResolvedValue(undefined);

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
        undefined,
        undefined,
        beforePush,
      );
      await new Promise((r) => setTimeout(r, 10));
      fireMessage(getCallback(), channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);
      await resultPromise;

      expect(
        mockRemoteExecuteSubscribeService.pushCommandWithConversation,
      ).toHaveBeenCalledWith(
        testConversationId,
        testWorkspaceId,
        testSessionId,
        testCommand,
        beforePush,
        undefined,
      );
    });

    it('hands opts to the push', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
        undefined,
        undefined,
        undefined,
        { interceptTls: true },
      );
      await new Promise((r) => setTimeout(r, 10));
      fireMessage(getCallback(), channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);
      await resultPromise;

      expect(
        mockRemoteExecuteSubscribeService.pushCommandWithConversation,
      ).toHaveBeenCalledWith(
        testConversationId,
        testWorkspaceId,
        testSessionId,
        testCommand,
        undefined,
        { interceptTls: true },
      );
    });

    it('should keep a browser screenshot for the result only, without ending the wait', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();
      const onEvent = jest.fn();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
        onEvent,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'Example\n');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_IMAGE', '/9j/AAAA');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.image).toBe('/9j/AAAA');
      expect(result.stdout).toBe('Example\n');
      expect(result.error).toBeNull();
      expect(result.exitCode).toBe(0);
      // The live terminal streams text: the image never reaches it.
      expect(
        (onEvent.mock.calls as Array<[{ type: number }]>).map(([e]) => e.type),
      ).toEqual([1, 3]);
    });

    it('should collect STDERR alongside STDOUT', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'ok\n');
      fireMessage(
        cb,
        channel,
        'REMOTE_EXECUTE_RESULT_STDERR',
        'warning: deprecated\n',
      );
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('ok\n');
      expect(result.stderr).toBe('warning: deprecated\n');
      expect(result.exitCode).toBe(0);
    });

    it('should combine multiple STDOUT/STDERR events using single reduce (P4)', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'chunk1');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'chunk2');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDERR', 'err1');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDERR', 'err2');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('chunk1chunk2');
      expect(result.stderr).toBe('err1err2');
    });

    it('should handle ERROR event type with error data', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(
        cb,
        channel,
        'REMOTE_EXECUTE_RESULT_STDOUT',
        'partial output\n',
      );
      fireMessage(
        cb,
        channel,
        'REMOTE_EXECUTE_RESULT_ERROR',
        'command not found',
        127,
      );

      const result = await resultPromise;

      expect(result.stdout).toBe('partial output\n');
      expect(result.error).toBe('command not found');
      expect(result.exitCode).toBeNull(); // ERROR, not EXIT
      expect(result.timedOut).toBe(false);
    });

    it('should handle numeric event types directly', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      // STDOUT = 1, EXIT = 3 (ResultEventType enum values)
      fireMessage(cb, channel, 1, 'numeric type stdout\n');
      fireMessage(cb, channel, 3, '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('numeric type stdout\n');
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
    });

    // ------------------------------------------------------------------
    // Timeout
    // ------------------------------------------------------------------
    it('should return timedOut: true when no EXIT or ERROR within timeoutMs', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        50,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      // Fire STDOUT only — no EXIT or ERROR
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'partial...\n');

      const result = await resultPromise;

      expect(result.timedOut).toBe(true);
      expect(result.stdout).toBe('partial...\n');
      expect(result.exitCode).toBeNull();
      expect(result.error).toBeNull();
    });

    it('should timeout when no events at all are received', async () => {
      setupCapturedSubscribe();
      setupPushSuccess();

      const result = await service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        50,
      );

      expect(result.timedOut).toBe(true);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    });

    // ------------------------------------------------------------------
    // No worker
    // ------------------------------------------------------------------
    it('should throw ServiceUnavailableException when pushCommandWithConversation returns null', async () => {
      setupCapturedSubscribe();
      mockRemoteExecuteSubscribeService.pushCommandWithConversation.mockResolvedValue(
        null,
      );

      await expect(
        service.waitForResult(
          testCommand,
          testSessionId,
          testConversationId,
          testWorkspaceId,
          5000,
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('should unsubscribe on push failure (no worker)', async () => {
      setupCapturedSubscribe();
      mockRemoteExecuteSubscribeService.pushCommandWithConversation.mockResolvedValue(
        null,
      );

      try {
        await service.waitForResult(
          testCommand,
          testSessionId,
          testConversationId,
          testWorkspaceId,
          5000,
        );
      } catch {
        // Expected
      }

      expect(mockRedisService.unsubscribe).toHaveBeenCalledWith(channel);
    });

    // ------------------------------------------------------------------
    // Channel filtering (P0)
    // ------------------------------------------------------------------
    it('should ignore messages on wrong channel (P0)', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        50,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      // EXIT on wrong channel — should be ignored
      fireMessage(
        cb,
        'remote-execute:results:other-session',
        'REMOTE_EXECUTE_RESULT_EXIT',
        '',
        0,
        'cmd-other',
        'other-session',
      );

      // No EXIT on correct channel → timeout
      const result = await resultPromise;

      expect(result.timedOut).toBe(true);
    });

    it('should process messages on correct channel even after wrong-channel traffic', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(
        cb,
        'other-channel',
        'REMOTE_EXECUTE_RESULT_STDOUT',
        'wrong',
        0,
      );
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'correct\n');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('correct\n');
      expect(result.timedOut).toBe(false);
    });

    // ------------------------------------------------------------------
    // onEvent callback
    // ------------------------------------------------------------------
    it('should call onEvent callback for each event', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();
      const onEvent = jest.fn();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
        onEvent,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'line 1\n');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDERR', 'err 1\n');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      await resultPromise;

      expect(onEvent).toHaveBeenCalledTimes(3);
      expect(onEvent).toHaveBeenNthCalledWith(1, {
        type: 1,
        data: 'line 1\n',
        exitCode: 0,
      });
      expect(onEvent).toHaveBeenNthCalledWith(2, {
        type: 2,
        data: 'err 1\n',
        exitCode: 0,
      });
      expect(onEvent).toHaveBeenNthCalledWith(3, {
        type: 3,
        data: '',
        exitCode: 0,
      });
    });

    it('should log and continue when onEvent throws (P7)', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const onEvent = jest.fn().mockImplementation(() => {
        throw new Error('callback explosion');
      });

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
        onEvent,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      // STDOUT — onEvent throws but execution continues
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'line 1\n');
      // EXIT — still processed after previous onEvent threw
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('line 1\n');
      expect(result.timedOut).toBe(false);
      expect(onEvent).toHaveBeenCalledTimes(2);
    });

    // ------------------------------------------------------------------
    // Completion behavior
    // ------------------------------------------------------------------
    it('should call removeSession on EXIT', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      await resultPromise;

      expect(
        mockRemoteExecuteSubscribeService.removeSession,
      ).toHaveBeenCalledWith(testSessionId);
    });

    it('should call removeSession on ERROR', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_ERROR', 'exec failed', 1);

      await resultPromise;

      expect(
        mockRemoteExecuteSubscribeService.removeSession,
      ).toHaveBeenCalledWith(testSessionId);
    });

    it('cancels the command on its worker when core times out', async () => {
      setupCapturedSubscribe();
      setupPushSuccess();
      const pushed = (await mockRemoteExecuteSubscribeService
        .pushCommandWithConversation()) as { workerId: string };

      const result = await service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        20,
      );

      expect(result.timedOut).toBe(true);
      expect(
        mockRemoteExecuteSubscribeService.pushCancelToolRun,
      ).toHaveBeenCalledWith(pushed.workerId, testSessionId);
    });

    it('cancels the command on its worker when the user aborts', async () => {
      setupCapturedSubscribe();
      setupPushSuccess();
      const controller = new AbortController();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
        undefined,
        controller.signal,
      );
      await new Promise((r) => setTimeout(r, 10));
      controller.abort();
      await resultPromise;

      expect(
        mockRemoteExecuteSubscribeService.pushCancelToolRun,
      ).toHaveBeenCalledTimes(1);
    });

    it('does not cancel a command that finished', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );
      await new Promise((r) => setTimeout(r, 10));
      fireMessage(getCallback(), channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);
      await resultPromise;

      expect(
        mockRemoteExecuteSubscribeService.pushCancelToolRun,
      ).not.toHaveBeenCalled();
    });

    it('should call removeSession on timeout (no EXIT/ERROR) to prevent session leak', async () => {
      setupCapturedSubscribe();
      setupPushSuccess();

      await service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        50,
      );

      expect(
        mockRemoteExecuteSubscribeService.removeSession,
      ).toHaveBeenCalledWith(testSessionId);
    });

    // ------------------------------------------------------------------
    // Redis message parsing error resilience
    // ------------------------------------------------------------------
    it('should log warning and continue when Redis message is invalid JSON', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      // Garbage that can't be parsed
      cb(channel, 'not-valid-json{{{');

      // Valid EXIT still processed
      cb(
        channel,
        JSON.stringify({
          id: 'cmd-1',
          sessionId: testSessionId,
          type: 'REMOTE_EXECUTE_RESULT_EXIT',
          data: '',
          exitCode: 0,
        }),
      );

      const result = await resultPromise;

      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
    });

    // ------------------------------------------------------------------
    // Edge: unknown event type normalizes to ERROR
    // ------------------------------------------------------------------
    it('should skip unknown event types and continue waiting for EXIT', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      // Unknown string — should be logged and skipped, NOT terminate
      fireMessage(
        cb,
        channel,
        'SOME_FUTURE_EVENT_TYPE',
        'unknown event data',
        0,
      );

      // STDOUT after unknown type still processed
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'output\n');

      // EXIT terminates normally
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);

      const result = await resultPromise;

      expect(result.stdout).toBe('output\n');
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(
        mockRemoteExecuteSubscribeService.removeSession,
      ).toHaveBeenCalledWith(testSessionId);
    });

    // ------------------------------------------------------------------
    // Edge: SUBSCRIBE first, then push (race condition prevention)
    // ------------------------------------------------------------------
    it('should subscribe to Redis BEFORE pushing the command', async () => {
      const subscribeOrder: string[] = [];
      let capturedCb: SubscribeCallback;

      mockRedisService.subscribe.mockImplementation(
        (_ch: string, cb: SubscribeCallback) => {
          subscribeOrder.push('subscribe');
          capturedCb = cb;
          return Promise.resolve();
        },
      );

      mockRemoteExecuteSubscribeService.pushCommandWithConversation.mockImplementation(
        () => {
          subscribeOrder.push('pushCommand');
          return Promise.resolve({ id: 'cmd-1', workerId: 'worker-1' });
        },
      );

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));

      capturedCb!(
        channel,
        JSON.stringify({
          id: 'cmd-1',
          sessionId: testSessionId,
          type: 'REMOTE_EXECUTE_RESULT_EXIT',
          data: '',
          exitCode: 0,
        }),
      );

      await resultPromise;

      expect(subscribeOrder).toEqual(['subscribe', 'pushCommand']);
    });

    // ------------------------------------------------------------------
    // Edge: resolved flag prevents duplicate processing
    // ------------------------------------------------------------------
    it('should ignore events after EXIT has already been processed', async () => {
      const { getCallback } = setupCapturedSubscribe();
      setupPushSuccess();

      const resultPromise = service.waitForResult(
        testCommand,
        testSessionId,
        testConversationId,
        testWorkspaceId,
        5000,
      );

      await new Promise((r) => setTimeout(r, 10));
      const cb = getCallback();

      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'before exit\n');
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_EXIT', '', 0);
      // Late event after EXIT — should be ignored
      fireMessage(cb, channel, 'REMOTE_EXECUTE_RESULT_STDOUT', 'after exit\n');

      const result = await resultPromise;

      expect(result.stdout).toBe('before exit\n');
      expect(result.timedOut).toBe(false);
    });
  });

  describe('waitForToolRun', () => {
    const sessionId = 'run-1';
    const channel = `remote-execute:results:${sessionId}`;
    const toolRun = {
      tool: 'nmap',
      image: 'img',
      target: 'example.com',
      configJson: '',
    };

    let cb: SubscribeCallback;
    beforeEach(() => {
      mockRedisService.subscribe.mockImplementation(
        (_ch: string, fn: SubscribeCallback) => {
          cb = fn;
          return Promise.resolve();
        },
      );
      mockRemoteExecuteSubscribeService.pushToolRun.mockReturnValue({
        id: 'cmd-9',
        workerId: 'wk-1',
      });
    });

    it('pushes the tool run to the worker and returns the raw output', async () => {
      const promise = service.waitForToolRun('wk-1', toolRun, sessionId, 5000);
      await new Promise((r) => setTimeout(r, 10));
      cb(channel, JSON.stringify({ type: 1, data: 'open 80\n' }));
      cb(channel, JSON.stringify({ type: 3, data: '', exitCode: 0 }));

      const result = await promise;
      expect(
        mockRemoteExecuteSubscribeService.pushToolRun,
      ).toHaveBeenCalledWith('wk-1', sessionId, toolRun);
      expect(result).toMatchObject({
        command: 'nmap example.com',
        stdout: 'open 80\n',
        exitCode: 0,
        error: null,
        timedOut: false,
      });
    });

    it('stops waiting when the call is aborted and cancels the worker run', async () => {
      const controller = new AbortController();
      const promise = service.waitForToolRun(
        'wk-1',
        toolRun,
        sessionId,
        60_000,
        {
          abortSignal: controller.signal,
        },
      );
      await new Promise((r) => setTimeout(r, 10));
      controller.abort();

      const result = await promise;
      expect(result.error).toBe('Cancelled by user');
      expect(result.timedOut).toBe(false);
      expect(mockRedisService.unsubscribe).toHaveBeenCalledWith(channel);
      expect(
        mockRemoteExecuteSubscribeService.pushCancelToolRun,
      ).toHaveBeenCalledWith('wk-1', sessionId);
    });

    it('never pushes a run that was aborted before it started', async () => {
      const controller = new AbortController();
      controller.abort();

      const result = await service.waitForToolRun(
        'wk-1',
        toolRun,
        sessionId,
        60_000,
        { abortSignal: controller.signal },
      );
      expect(result.error).toBe('Cancelled by user');
      expect(
        mockRemoteExecuteSubscribeService.pushToolRun,
      ).not.toHaveBeenCalled();
      expect(mockRedisService.unsubscribe).toHaveBeenCalledWith(channel);
    });

    it('cancels the worker run when core times out', async () => {
      const result = await service.waitForToolRun(
        'wk-1',
        toolRun,
        sessionId,
        20,
      );
      expect(result.timedOut).toBe(true);
      expect(
        mockRemoteExecuteSubscribeService.pushCancelToolRun,
      ).toHaveBeenCalledWith('wk-1', sessionId);
    });

    it('does not cancel a run that finished', async () => {
      const promise = service.waitForToolRun('wk-1', toolRun, sessionId, 5000);
      await new Promise((r) => setTimeout(r, 10));
      cb(channel, JSON.stringify({ type: 3, data: '', exitCode: 0 }));
      await promise;
      expect(
        mockRemoteExecuteSubscribeService.pushCancelToolRun,
      ).not.toHaveBeenCalled();
    });

    it('keeps at most maxOutputChars of stdout', async () => {
      const promise = service.waitForToolRun('wk-1', toolRun, sessionId, 5000, {
        maxOutputChars: 10,
      });
      await new Promise((r) => setTimeout(r, 10));
      cb(channel, JSON.stringify({ type: 1, data: '1234567' }));
      cb(channel, JSON.stringify({ type: 1, data: '89abcdef' }));
      cb(channel, JSON.stringify({ type: 1, data: 'ghij' }));
      cb(channel, JSON.stringify({ type: 3, data: '', exitCode: 0 }));

      const result = await promise;
      expect(result.stdout).toBe('123456789a');
      expect(result.stdoutTruncated).toBe(true);
    });

    it('runs onPushed after the push, and still sees a fast EXIT', async () => {
      const order: string[] = [];
      mockRemoteExecuteSubscribeService.pushToolRun.mockImplementation(() => {
        order.push('push');
        return { id: 'cmd-9', workerId: 'wk-1' };
      });
      const result = await service.waitForToolRun(
        'wk-1',
        toolRun,
        sessionId,
        5000,
        {
          onPushed: async () => {
            order.push('pin');
            // The run finishes while the pin is being written.
            cb(channel, JSON.stringify({ type: 3, data: '', exitCode: 0 }));
            await new Promise((r) => setTimeout(r, 5));
          },
        },
      );
      expect(order).toEqual(['push', 'pin']);
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
    });

    it('throws when the worker stream is gone', async () => {
      mockRemoteExecuteSubscribeService.pushToolRun.mockReturnValue(null);
      await expect(
        service.waitForToolRun('wk-1', toolRun, sessionId, 5000),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe('callBrowser', () => {
    const key = `b-${'c'.repeat(64)}`;
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'browser_snapshot', arguments: {} },
    };
    const opts = {
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
      sessionKey: key,
      body,
      liveView: true,
      image: 'ghcr.io/x/connector-obscura:1',
    };
    const response = {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'page' }] },
    };

    let cb: SubscribeCallback | undefined;
    let subscribedChannel: string | undefined;
    let pushedId: string | undefined;
    const channel = () => `remote-execute:results:${pushedId}`;
    const reply = (type: number, data = '') =>
      cb!(channel(), JSON.stringify({ id: pushedId, sessionId: pushedId, type, data, exitCode: 0 }));
    const accept = () =>
      cb!(
        channel(),
        JSON.stringify({ id: pushedId, sessionId: pushedId, type: REMOTE_EXECUTE_ACCEPTED }),
      );

    beforeEach(() => {
      cb = undefined;
      subscribedChannel = undefined;
      pushedId = undefined;
      mockRedisService.subscribe.mockImplementation(
        (ch: string, fn: SubscribeCallback) => {
          subscribedChannel = ch;
          cb = fn;
          return Promise.resolve();
        },
      );
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-1', pin: false },
      );
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        true,
      );
      mockRemoteExecuteSubscribeService.pushBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          pushedId = id;
          return true;
        },
      );
    });

    it('subscribes before pushing, then returns the parsed JSON-RPC response and the live view', async () => {
      mockRemoteExecuteSubscribeService.pushBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          // The result channel already exists when the call reaches the worker
          expect(subscribedChannel).toBe(`remote-execute:results:${id}`);
          pushedId = id;
          return true;
        },
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(5, 'iVBORw0K');
      reply(3);

      await expect(promise).resolves.toEqual({ response, image: 'iVBORw0K' });
      const [pushed] =
        mockRemoteExecuteSubscribeService.pushBrowserCall.mock.calls[0];
      // The worker caps live browsers per workspace with workspaceId
      expect(pushed).toEqual({
        workerId: 'wk-1',
        id: expect.any(String),
        sessionKey: key,
        image: opts.image,
        body: expect.any(Buffer),
        liveView: true,
        workspaceId: 'ws-1',
      });
      expect(JSON.parse((pushed.body as Buffer).toString('utf8'))).toEqual(body);
      // Browser calls (only) may go to a pin another core instance holds
      expect(
        mockRemoteExecuteSubscribeService.pickConversationWorker,
      ).toHaveBeenCalledWith('conv-1', 'ws-1', expect.any(Function), {
        allowRemote: true,
      });
      expect(
        mockRemoteExecuteSubscribeService.forwardBrowserCall,
      ).not.toHaveBeenCalled();
      expect(mockRedisService.unsubscribe).toHaveBeenCalledWith(channel());
    });

    it("forwards the call to the core instance holding the pinned worker's stream", async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-far', pin: false, remote: true },
      );
      mockRemoteExecuteSubscribeService.forwardBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          expect(subscribedChannel).toBe(`remote-execute:results:${id}`);
          pushedId = id;
          return Promise.resolve(true);
        },
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      // The holder pushed it; the worker's results come back over Redis
      reply(1, JSON.stringify(response));
      reply(3);

      await expect(promise).resolves.toEqual({ response });
      expect(
        mockRemoteExecuteSubscribeService.forwardBrowserCall,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          workerId: 'wk-far',
          sessionKey: key,
          workspaceId: 'ws-1',
        }),
      );
      // Not served by a local worker, and the pin stays as it is
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserCall,
      ).not.toHaveBeenCalled();
    });

    describe('receipt of a forwarded call', () => {
      beforeEach(() => {
        jest.useFakeTimers();
        mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
          { workerId: 'wk-far', pin: false, remote: true },
        );
        mockRemoteExecuteSubscribeService.forwardBrowserCall.mockImplementation(
          ({ id }: { id: string }) => {
            pushedId = id;
            return Promise.resolve(true);
          },
        );
      });
      afterEach(() => jest.useRealTimers());

      it('waits past the receipt window for the result once the holder accepted the call', async () => {
        const promise = service.callBrowser(opts);
        await jest.advanceTimersByTimeAsync(0);
        accept();
        await jest.advanceTimersByTimeAsync(5_000);
        reply(1, JSON.stringify(response));
        reply(3);

        await expect(promise).resolves.toEqual({ response });
      });

      it('reports a call no holder accepted within 2 s as not sent', async () => {
        const settled = service.callBrowser(opts).catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(1_999);
        expect(mockRedisService.unsubscribe).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);

        const err = await settled;
        expect(err).toBeInstanceOf(BrowserCallError);
        expect((err as Error).message).toBe(BROWSER_NOT_DELIVERED_MESSAGE);
        expect(BROWSER_NOT_DELIVERED_MESSAGE).toBe(
          "the browser's worker did not answer; retry the action",
        );
        expect(mockRedisService.unsubscribe).toHaveBeenCalledWith(channel());
        expect(
          mockRemoteExecuteSubscribeService.removeSession,
        ).toHaveBeenCalledWith(pushedId);
        // Settled once, in Redis: the holder can no longer push it
        expect(
          mockRemoteExecuteSubscribeService.abandonForwardedBrowserCall,
        ).toHaveBeenCalledWith(pushedId);
      });

      it('keeps waiting without a receipt when the holder claimed the call first', async () => {
        mockRemoteExecuteSubscribeService.abandonForwardedBrowserCall.mockResolvedValue(
          false,
        );
        const promise = service.callBrowser(opts);
        await jest.advanceTimersByTimeAsync(5_000);
        expect(mockRedisService.unsubscribe).not.toHaveBeenCalled();
        reply(1, JSON.stringify(response));
        reply(3);

        await expect(promise).resolves.toEqual({ response });
      });

      it('times out as "page state unknown" when the holder claimed the call and nothing came', async () => {
        mockRemoteExecuteSubscribeService.abandonForwardedBrowserCall.mockResolvedValue(
          false,
        );
        const settled = service.callBrowser(opts).catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(BROWSER_CALL_TIMEOUT_MS);

        expect((await settled as Error).message).toBe(BROWSER_CALL_TIMEOUT_MESSAGE);
      });

      it('keeps waiting when the claim itself fails', async () => {
        mockRemoteExecuteSubscribeService.abandonForwardedBrowserCall.mockRejectedValue(
          new Error('redis down'),
        );
        const settled = service.callBrowser(opts).catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(BROWSER_CALL_TIMEOUT_MS);

        expect((await settled as Error).message).toBe(BROWSER_CALL_TIMEOUT_MESSAGE);
      });

      it('times out with the usual text when an accepted call gets no result', async () => {
        const settled = service.callBrowser(opts).catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(0);
        accept();
        await jest.advanceTimersByTimeAsync(BROWSER_CALL_TIMEOUT_MS);

        const err = await settled;
        expect(err).toBeInstanceOf(BrowserCallError);
        expect((err as Error).message).toBe(BROWSER_CALL_TIMEOUT_MESSAGE);
      });

      it('takes a result that comes before the receipt as the receipt', async () => {
        const promise = service.callBrowser(opts);
        await jest.advanceTimersByTimeAsync(0);
        reply(1, JSON.stringify(response));
        await jest.advanceTimersByTimeAsync(3_000);
        reply(3);

        await expect(promise).resolves.toEqual({ response });
      });
    });

    it('waits for no receipt from a worker it pushed to itself', async () => {
      jest.useFakeTimers();
      try {
        const promise = service.callBrowser(opts);
        await jest.advanceTimersByTimeAsync(5_000);
        reply(1, JSON.stringify(response));
        reply(3);
        await expect(promise).resolves.toEqual({ response });
      } finally {
        jest.useRealTimers();
      }
    });

    it('throws ServiceUnavailable when a forwarded call cannot be published', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-far', pin: false, remote: true },
      );
      mockRemoteExecuteSubscribeService.forwardBrowserCall.mockResolvedValue(
        false,
      );
      await expect(service.callBrowser(opts)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('accepts a response split over several STDOUT events, without an image', async () => {
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      const text = JSON.stringify(response);
      reply(1, text.slice(0, 10));
      reply(1, text.slice(10));
      reply(3);

      await expect(promise).resolves.toEqual({ response });
    });

    it('reads the reply from Redis messages that carry proto enum names', async () => {
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      cb!(
        channel(),
        JSON.stringify({
          id: pushedId,
          sessionId: pushedId,
          type: 'REMOTE_EXECUTE_RESULT_STDOUT',
          data: JSON.stringify(response),
          exitCode: 0,
        }),
      );
      cb!(
        channel(),
        JSON.stringify({
          id: pushedId,
          sessionId: pushedId,
          type: 'REMOTE_EXECUTE_RESULT_EXIT',
          data: '',
          exitCode: 0,
        }),
      );

      await expect(promise).resolves.toEqual({ response });
    });

    it('claims the pin for a fallback worker before pushing, first writer wins', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-1', pin: true, replaces: 'wk-gone' },
      );
      mockRemoteExecuteSubscribeService.pushBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          // Claimed before the worker gets the call
          expect(
            mockRemoteExecuteSubscribeService.claimConversationPin,
          ).toHaveBeenCalledWith('conv-1', 'wk-1', 'wk-gone');
          pushedId = id;
          return true;
        },
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(3);
      await promise;

      expect(
        mockRemoteExecuteSubscribeService.pickConversationWorker,
      ).toHaveBeenCalledTimes(1);
    });

    it('forwards a call whose local stream another instance has taken over', async () => {
      mockRemoteExecuteSubscribeService.yieldIfHeldElsewhere.mockResolvedValue(
        true,
      );
      mockRemoteExecuteSubscribeService.forwardBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          pushedId = id;
          return Promise.resolve(true);
        },
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(3);
      await expect(promise).resolves.toEqual({ response });

      expect(
        mockRemoteExecuteSubscribeService.yieldIfHeldElsewhere,
      ).toHaveBeenCalledWith('wk-1');
      expect(
        mockRemoteExecuteSubscribeService.forwardBrowserCall,
      ).toHaveBeenCalledWith(expect.objectContaining({ workerId: 'wk-1' }));
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserCall,
      ).not.toHaveBeenCalled();
    });

    it('checks no holder mark for a pick that is already remote', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-far', pin: false, remote: true },
      );
      mockRemoteExecuteSubscribeService.forwardBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          pushedId = id;
          return Promise.resolve(true);
        },
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(3);
      await promise;
      expect(
        mockRemoteExecuteSubscribeService.yieldIfHeldElsewhere,
      ).not.toHaveBeenCalled();
    });

    it('uses the pin another call won meanwhile, picking once more', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker
        .mockResolvedValueOnce({ workerId: 'wk-1', pin: true })
        .mockResolvedValueOnce({ workerId: 'wk-2', pin: false });
      mockRemoteExecuteSubscribeService.claimConversationPin.mockResolvedValue(
        false,
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(3);
      await expect(promise).resolves.toEqual({ response });

      expect(
        mockRemoteExecuteSubscribeService.pushBrowserCall,
      ).toHaveBeenCalledWith(expect.objectContaining({ workerId: 'wk-2' }));
      expect(
        mockRemoteExecuteSubscribeService.claimConversationPin,
      ).toHaveBeenCalledTimes(1);
    });

    it("forwards to the winner's pin when another instance holds it", async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker
        .mockResolvedValueOnce({ workerId: 'wk-1', pin: true })
        .mockResolvedValueOnce({ workerId: 'wk-far', pin: false, remote: true });
      mockRemoteExecuteSubscribeService.claimConversationPin.mockResolvedValue(
        false,
      );
      mockRemoteExecuteSubscribeService.forwardBrowserCall.mockImplementation(
        ({ id }: { id: string }) => {
          pushedId = id;
          return Promise.resolve(true);
        },
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(3);
      await expect(promise).resolves.toEqual({ response });

      expect(
        mockRemoteExecuteSubscribeService.forwardBrowserCall,
      ).toHaveBeenCalledWith(expect.objectContaining({ workerId: 'wk-far' }));
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserCall,
      ).not.toHaveBeenCalled();
    });

    it('claims at most once: a second pick that would pin is used without pinning', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker
        .mockResolvedValueOnce({ workerId: 'wk-1', pin: true })
        .mockResolvedValueOnce({ workerId: 'wk-3', pin: true });
      mockRemoteExecuteSubscribeService.claimConversationPin.mockResolvedValue(
        false,
      );
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, JSON.stringify(response));
      reply(3);
      await expect(promise).resolves.toEqual({ response });

      expect(
        mockRemoteExecuteSubscribeService.claimConversationPin,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockRemoteExecuteSubscribeService.pickConversationWorker,
      ).toHaveBeenCalledTimes(2);
    });

    it('does not claim a pin for a fallback without the browser', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-1', pin: true },
      );
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        false,
      );
      await expect(service.callBrowser(opts)).rejects.toThrow(BrowserCallError);
      expect(
        mockRemoteExecuteSubscribeService.claimConversationPin,
      ).not.toHaveBeenCalled();
    });

    it('asks for a fallback worker that supports the browser', async () => {
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        false,
      );
      await expect(service.callBrowser(opts)).rejects.toThrow(BrowserCallError);

      const [conversationId, workspaceId, prefer] =
        mockRemoteExecuteSubscribeService.pickConversationWorker.mock.calls[0];
      expect([conversationId, workspaceId]).toEqual(['conv-1', 'ws-1']);
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockClear();
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        true,
      );
      await expect(prefer('wk-2')).resolves.toBe(true);
      expect(
        mockRemoteExecuteSubscribeService.workerSupportsBrowser,
      ).toHaveBeenCalledWith('wk-2');
    });

    it('refuses a worker without the browser, before subscribing or pushing', async () => {
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        false,
      );

      await expect(service.callBrowser(opts)).rejects.toThrow(
        new BrowserCallError(
          'this worker does not support the browser; upgrade the worker',
        ),
      );
      expect(
        mockRemoteExecuteSubscribeService.workerSupportsBrowser,
      ).toHaveBeenCalledWith('wk-1');
      expect(mockRedisService.subscribe).not.toHaveBeenCalled();
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserCall,
      ).not.toHaveBeenCalled();
    });

    it('throws ServiceUnavailable when no worker serves the conversation', async () => {
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        null,
      );
      await expect(service.callBrowser(opts)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('throws ServiceUnavailable when the push fails (stream on another instance)', async () => {
      mockRemoteExecuteSubscribeService.pushBrowserCall.mockReturnValue(false);
      await expect(service.callBrowser(opts)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(mockRedisService.unsubscribe).toHaveBeenCalled();
    });

    it('surfaces the worker ERROR text', async () => {
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(
        4,
        "the worker's browser limit (8) is reached; call browser_close on a browser you no longer need, or retry later",
      );

      await expect(promise).rejects.toThrow(
        new BrowserCallError(
          "the worker's browser limit (8) is reached; call browser_close on a browser you no longer need, or retry later",
        ),
      );
    });

    it('times out after 60 s with a model-readable error', async () => {
      jest.useFakeTimers();
      const promise = service.callBrowser(opts);
      const settled = promise.catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(59_999);
      expect(mockRedisService.unsubscribe).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      const err = await settled;
      expect(err).toBeInstanceOf(BrowserCallError);
      expect((err as Error).message).toBe(BROWSER_CALL_TIMEOUT_MESSAGE);
      expect(BROWSER_CALL_TIMEOUT_MS).toBe(60_000);
      expect(mockRedisService.unsubscribe).toHaveBeenCalledWith(channel());
    });

    it('stops waiting on abort', async () => {
      const controller = new AbortController();
      const promise = service.callBrowser({
        ...opts,
        abortSignal: controller.signal,
      });
      await new Promise((r) => setTimeout(r, 10));
      controller.abort();

      await expect(promise).rejects.toThrow(
        new BrowserCallError('Cancelled by user'),
      );
    });

    it('reports a response over the 16 MiB cap as too large', async () => {
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, 'x'.repeat(16 * 1024 * 1024 + 1));
      reply(3);

      await expect(promise).rejects.toThrow(/too large/);
    });

    it('rejects a reply that is not JSON', async () => {
      const promise = service.callBrowser(opts);
      await new Promise((r) => setTimeout(r, 10));
      reply(1, 'not json');
      reply(3);

      await expect(promise).rejects.toThrow(BrowserCallError);
    });
  });

  describe('closeBrowser', () => {
    const key = `b-${'d'.repeat(64)}`;

    it('sends BROWSER_CLOSE to the given worker', async () => {
      await expect(service.closeBrowser({ workerId: 'wk-1', workspaceId: 'ws-1' }, key)).resolves.toBe(
        true,
      );
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserClose,
      ).toHaveBeenCalledWith('wk-1', key, 'ws-1');
    });

    it("sends BROWSER_CLOSE to the conversation's pinned worker without picking or pinning", async () => {
      mockRemoteExecuteSubscribeService.findConversationPin.mockResolvedValue(
        'wk-2',
      );
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        true,
      );

      await expect(
        service.closeBrowser(
          { conversationId: 'conv-1', workspaceId: 'ws-1' },
          key,
        ),
      ).resolves.toBe(true);
      expect(
        mockRemoteExecuteSubscribeService.findConversationPin,
      ).toHaveBeenCalledWith('conv-1', 'ws-1');
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserClose,
      ).toHaveBeenCalledWith('wk-2', key, 'ws-1');
      expect(
        mockRemoteExecuteSubscribeService.pickConversationWorker,
      ).not.toHaveBeenCalled();
    });

    it('pinned worker not local → no close sent to a fallback worker', async () => {
      // The pin is on another instance; a local fallback would be picked by
      // pickConversationWorker but holds no such session.
      mockRemoteExecuteSubscribeService.pickConversationWorker.mockResolvedValue(
        { workerId: 'wk-local-fallback', pin: false },
      );
      mockRemoteExecuteSubscribeService.findConversationPin.mockResolvedValue(
        'wk-remote',
      );
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValue(
        true,
      );

      await service.closeBrowser({ conversationId: 'c', workspaceId: 'ws' }, key);

      expect(
        mockRemoteExecuteSubscribeService.pushBrowserClose,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserClose,
      ).toHaveBeenCalledWith('wk-remote', key, 'ws');
    });

    it('sends nothing when the conversation has no pin, or a pin without the browser', async () => {
      mockRemoteExecuteSubscribeService.findConversationPin.mockResolvedValueOnce(
        null,
      );
      await expect(
        service.closeBrowser({ conversationId: 'c', workspaceId: 'ws' }, key),
      ).resolves.toBe(false);

      mockRemoteExecuteSubscribeService.findConversationPin.mockResolvedValueOnce(
        'old',
      );
      mockRemoteExecuteSubscribeService.workerSupportsBrowser.mockResolvedValueOnce(
        false,
      );
      await expect(
        service.closeBrowser({ conversationId: 'c', workspaceId: 'ws' }, key),
      ).resolves.toBe(false);
      expect(
        mockRemoteExecuteSubscribeService.pushBrowserClose,
      ).not.toHaveBeenCalled();
    });

    it('resolves false when the close cannot be fanned out', async () => {
      mockRemoteExecuteSubscribeService.pushBrowserClose.mockRejectedValue(
        new Error('redis down'),
      );
      await expect(service.closeBrowser({ workerId: 'wk-1', workspaceId: 'ws-1' }, key)).resolves.toBe(
        false,
      );
    });
  });
});

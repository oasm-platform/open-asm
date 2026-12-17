import type { ExecutionContext } from '@nestjs/common';
import {
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
// better-auth ships ESM that the SWC jest transform does not process; the guard
// only needs fromNodeHeaders, so stub the module (same approach as
// notifications.controller.spec.ts).
jest.mock('better-auth/node', () => ({
  fromNodeHeaders: jest.fn(),
}));

import type { UserPresenceService } from '@/modules/auth/user-presence.service';
import type { RedisService } from '@/services/redis/redis.service';
import { Reflector } from '@nestjs/core';
import type { Auth } from 'better-auth/auth';
import {
  API_KEY_AUTH_FAILURE_LIMIT,
  API_KEY_AUTH_FAILURE_WINDOW_SECONDS,
  API_KEY_MIN_INTERVAL_MS,
  ROLE_METADATA_KEY,
} from '../constants/app.constants';
import { ApiKeyOnly } from '../decorators/api-key-access.decorator';
import { Role } from '../enums/enum';
import { UnauthenticatedError } from '../errors/domain.errors';
import { AuthGuard } from './auth.guard';

/**
 * Covers session authentication (including the class-level `@Roles` regression
 * from security-patch-2026-10-03, where Reflector.get on the handler alone
 * enforced nothing) and API key authentication: token extraction, the per-IP
 * failure limiter (counted after a failed attempt, never in front of a valid
 * key), the 1 request/second/key throttle and the principal handed to the
 * guards after it.
 */
describe('AuthGuard', () => {
  let guard: AuthGuard;
  let reflector: Reflector;
  let getSession: jest.Mock;
  let presence: { touch: jest.Mock };
  let authenticator: {
    authenticate: jest.Mock;
    isActive: jest.Mock;
    touchLastUsed: jest.Mock;
  };
  let redis: {
    multi: jest.Mock;
    set: jest.Mock;
    pttl: jest.Mock;
  };
  // MULTI pipeline of the failure counter: SET key 0 EX window NX, INCR key.
  let failureChain: { set: jest.Mock; incr: jest.Mock; exec: jest.Mock };
  // What INCR answers inside the pipeline, i.e. failures including this one.
  let failureCount: number;
  let request: {
    path: string;
    headers: Record<string, string>;
    socket?: { remoteAddress?: string };
    apiKey?: unknown;
    params?: Record<string, string>;
    session?: unknown;
    user?: unknown;
  };
  let response: { append: jest.Mock; setHeader: jest.Mock };
  let handlerFn: () => void;
  let classRef: new () => unknown;

  const makeContext = () =>
    ({
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
      getHandler: () => handlerFn,
      getClass: () => classRef,
    }) as unknown as ExecutionContext;

  const signedInAs = (role: Role, headers: Headers | null = null) =>
    getSession.mockResolvedValue({
      headers,
      response: { session: { id: 's1' }, user: { id: 'u1', role } },
    });

  beforeEach(() => {
    // Shape of getSession({ returnHeaders: true }).
    getSession = jest.fn().mockResolvedValue({ headers: null, response: null });
    response = { append: jest.fn(), setHeader: jest.fn() };
    request = {
      path: '/api/admin/system-configs',
      headers: {},
      params: {},
      socket: { remoteAddress: '203.0.113.9' },
    };
    handlerFn = function handler(): void {};
    classRef = class Controller {};

    presence = { touch: jest.fn() };
    authenticator = {
      authenticate: jest.fn(),
      isActive: jest.fn(),
      touchLastUsed: jest.fn().mockResolvedValue(undefined),
    };
    failureCount = 1;
    failureChain = {
      set: jest.fn(),
      incr: jest.fn(),
      exec: jest.fn(() =>
        Promise.resolve([
          [null, 'OK'],
          [null, failureCount],
        ]),
      ),
    };
    failureChain.set.mockReturnValue(failureChain);
    failureChain.incr.mockReturnValue(failureChain);
    redis = {
      multi: jest.fn(() => failureChain),
      set: jest.fn().mockResolvedValue('OK'),
      pttl: jest.fn().mockResolvedValue(-2),
    };

    reflector = new Reflector();
    guard = new AuthGuard(
      reflector,
      {
        options: { disabledPaths: [] },
        api: { getSession },
      } as unknown as Auth,
      presence as unknown as UserPresenceService,
      authenticator,
      { client: redis } as unknown as RedisService,
    );
  });

  describe('API key authentication', () => {
    const TOKEN = 'oasm_abcdefghijkl_0123456789012345678901234567890123456789012';
    const principal = {
      apiKeyId: 'k1',
      publicId: 'abcdefghijkl',
      name: 'ci',
      workspaceId: 'w1',
      memberId: 'm1',
      userId: 'u1',
      scopes: ['asset.read'],
    };
    const owner = { id: 'u1', email: 'a@b.c', name: 'A', role: Role.USER };

    beforeEach(() => {
      authenticator.authenticate.mockResolvedValue({ principal, owner });
    });

    it('authenticates a Bearer oasm_ token and attaches principal and owner', async () => {
      request.headers.authorization = `Bearer ${TOKEN}`;

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(authenticator.authenticate).toHaveBeenCalledWith(
        TOKEN,
        expect.any(Date),
      );
      expect(request.apiKey).toBe(principal);
      expect(request.user).toBe(owner);
      expect(request.session).toBeUndefined();
    });

    it('authenticates the x-oasm-api-key header', async () => {
      request.headers['x-oasm-api-key'] = TOKEN;

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(authenticator.authenticate).toHaveBeenCalledWith(
        TOKEN,
        expect.any(Date),
      );
    });

    it('accepts both headers when they carry the same token', async () => {
      request.headers.authorization = `Bearer ${TOKEN}`;
      request.headers['x-oasm-api-key'] = TOKEN;

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });

    describe('two different tokens in the two headers', () => {
      beforeEach(() => {
        request.headers.authorization = `Bearer ${TOKEN}`;
        request.headers['x-oasm-api-key'] = TOKEN.replace(
          'abcdefghijkl',
          'zzzzzzzzzzzz',
        );
      });

      it('is refused with 401, authenticates nothing and counts as a failure', async () => {
        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          UnauthorizedException,
        );
        expect(authenticator.authenticate).not.toHaveBeenCalled();
        expect(getSession).not.toHaveBeenCalled();
        expect(failureChain.incr).toHaveBeenCalledWith(
          'api-key-auth-fail:203.0.113.9',
        );
      });

      it('answers 429 once the IP is over the failure limit', async () => {
        failureCount = API_KEY_AUTH_FAILURE_LIMIT + 1;

        await expect(guard.canActivate(makeContext())).rejects.toMatchObject({
          status: 429,
        });
        expect(authenticator.authenticate).not.toHaveBeenCalled();
      });
    });

    it('ignores a Bearer without the oasm_ prefix and falls back to the session', async () => {
      request.headers.authorization = 'Bearer eyJhbGciOi.some.jwt';
      signedInAs(Role.USER);

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(authenticator.authenticate).not.toHaveBeenCalled();
      expect(getSession).toHaveBeenCalled();
      expect(request.apiKey).toBeUndefined();
    });

    it('never falls back to the session cookie once a key is presented', async () => {
      request.headers.authorization = `Bearer ${TOKEN}`;
      request.headers.cookie = 'better-auth.session_token=abc';
      authenticator.authenticate.mockRejectedValue(
        new UnauthenticatedError('Invalid API key'),
      );
      signedInAs(Role.USER);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
      expect(getSession).not.toHaveBeenCalled();
    });

    it('does not touch presence and does not set a session for key requests', async () => {
      request.headers['x-oasm-api-key'] = TOKEN;

      await guard.canActivate(makeContext());
      expect(presence.touch).not.toHaveBeenCalled();
      expect(getSession).not.toHaveBeenCalled();
    });

    describe('per-IP failure limiter', () => {
      const failKey = 'api-key-auth-fail:203.0.113.9';

      beforeEach(() => {
        request.headers['x-oasm-api-key'] = TOKEN;
        authenticator.authenticate.mockRejectedValue(
          new UnauthenticatedError('Invalid API key'),
        );
      });

      it('answers a failed key with 401 Invalid API key', async () => {
        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          new UnauthorizedException('Invalid API key'),
        );
      });

      it('counts the failure in one atomic pipeline that always carries a ttl', async () => {
        await expect(guard.canActivate(makeContext())).rejects.toBeDefined();

        expect(redis.multi).toHaveBeenCalledTimes(1);
        expect(failureChain.set).toHaveBeenCalledWith(
          failKey,
          0,
          'EX',
          API_KEY_AUTH_FAILURE_WINDOW_SECONDS,
          'NX',
        );
        expect(failureChain.incr).toHaveBeenCalledWith(failKey);
        expect(failureChain.exec).toHaveBeenCalledTimes(1);
      });

      it('still answers 401 on the failure that reaches the limit exactly', async () => {
        failureCount = API_KEY_AUTH_FAILURE_LIMIT;

        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it('answers 429, with no further information, for the failure past the limit', async () => {
        failureCount = API_KEY_AUTH_FAILURE_LIMIT + 1;

        await expect(guard.canActivate(makeContext())).rejects.toMatchObject({
          status: 429,
          message: 'Too many failed API key attempts',
        });
        expect(authenticator.authenticate).toHaveBeenCalledTimes(1);
      });

      it('never blocks a valid key, even from an IP that is over the limit', async () => {
        failureCount = API_KEY_AUTH_FAILURE_LIMIT + 50;
        authenticator.authenticate.mockResolvedValue({ principal, owner });

        await expect(guard.canActivate(makeContext())).resolves.toBe(true);
        expect(request.apiKey).toBe(principal);
        expect(redis.multi).not.toHaveBeenCalled();
      });

      it('does not count infrastructure errors as failed attempts', async () => {
        authenticator.authenticate.mockRejectedValue(new Error('db down'));

        await expect(guard.canActivate(makeContext())).rejects.toThrow('db down');
        expect(redis.multi).not.toHaveBeenCalled();
      });

      it('does not count successes', async () => {
        authenticator.authenticate.mockResolvedValue({ principal, owner });

        await guard.canActivate(makeContext());
        expect(redis.multi).not.toHaveBeenCalled();
      });

      it('fails open to a plain 401 when the Redis pipeline throws', async () => {
        failureChain.exec.mockRejectedValue(new Error('redis down'));

        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it('fails open to a plain 401 when a command inside the pipeline fails', async () => {
        failureChain.exec.mockResolvedValue([
          [null, 'OK'],
          [new Error('WRONGTYPE'), null],
        ]);

        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it('fails open to a plain 401 when the pipeline was discarded', async () => {
        failureChain.exec.mockResolvedValue(null);

        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it('counts an IPv4-mapped IPv6 peer under its IPv4 address', async () => {
        request.socket = { remoteAddress: '::ffff:203.0.113.9' };

        await expect(guard.canActivate(makeContext())).rejects.toBeDefined();
        expect(failureChain.incr).toHaveBeenCalledWith(failKey);
      });

      it('shares one counter across an IPv6 /64', async () => {
        request.socket = {
          remoteAddress: '2001:db8:1:2:aaaa:bbbb:cccc:dddd',
        };

        await expect(guard.canActivate(makeContext())).rejects.toBeDefined();
        expect(failureChain.incr).toHaveBeenCalledWith(
          'api-key-auth-fail:2001:db8:1:2::/64',
        );
      });

      describe('when the client IP cannot be resolved', () => {
        let warn: jest.SpyInstance;

        beforeEach(() => {
          request.socket = {};
          warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        });

        afterEach(() => warn.mockRestore());

        it('answers 401 without counting into a shared bucket', async () => {
          await expect(guard.canActivate(makeContext())).rejects.toThrow(
            UnauthorizedException,
          );
          expect(redis.multi).not.toHaveBeenCalled();
        });

        it('logs the problem once per process, not per request', async () => {
          for (let i = 0; i < 3; i++) {
            await expect(guard.canActivate(makeContext())).rejects.toThrow(
              UnauthorizedException,
            );
          }

          const unresolved = warn.mock.calls.filter(([message]) =>
            String(message).includes('client IP'),
          );
          expect(unresolved).toHaveLength(1);
        });
      });
    });

    describe('1 request/second/key throttle', () => {
      beforeEach(() => {
        request.headers['x-oasm-api-key'] = TOKEN;
      });

      it('claims api-key-rate:<id> with PX and NX after successful auth', async () => {
        await guard.canActivate(makeContext());
        expect(redis.set).toHaveBeenCalledWith(
          'api-key-rate:k1',
          '1',
          'PX',
          API_KEY_MIN_INTERVAL_MS,
          'NX',
        );
      });

      it('answers 429 with Retry-After rounded up to whole seconds when the slot is taken', async () => {
        redis.set.mockResolvedValue(null);
        redis.pttl.mockResolvedValue(430);

        await expect(guard.canActivate(makeContext())).rejects.toMatchObject({
          status: 429,
          message: 'API key rate limit exceeded',
        });
        expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '1');
        expect(authenticator.touchLastUsed).not.toHaveBeenCalled();
        expect(request.apiKey).toBeUndefined();
      });

      it('falls back to the full interval when the remaining ttl is unknown', async () => {
        redis.set.mockResolvedValue(null);
        redis.pttl.mockResolvedValue(-1);

        await expect(guard.canActivate(makeContext())).rejects.toMatchObject({
          status: 429,
        });
        expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '1');
      });

      it('does not count a throttled request as a failed authentication', async () => {
        redis.set.mockResolvedValue(null);
        redis.pttl.mockResolvedValue(500);

        await expect(guard.canActivate(makeContext())).rejects.toBeDefined();
        expect(redis.multi).not.toHaveBeenCalled();
      });

      it('fails open with a warning when Redis errors', async () => {
        redis.set.mockRejectedValue(new Error('redis down'));

        await expect(guard.canActivate(makeContext())).resolves.toBe(true);
        expect(request.apiKey).toBe(principal);
      });

      it('does not throttle an @ApiKeyOnly (MCP) route, even for back-to-back requests', async () => {
        Reflect.defineMetadata(ApiKeyOnly.KEY, true, handlerFn);
        redis.set.mockResolvedValue(null);
        redis.pttl.mockResolvedValue(900);

        await expect(guard.canActivate(makeContext())).resolves.toBe(true);
        await expect(guard.canActivate(makeContext())).resolves.toBe(true);
        expect(redis.set).not.toHaveBeenCalled();
        expect(request.apiKey).toBe(principal);
      });

      it('does not throttle a route whose controller is @ApiKeyOnly', async () => {
        Reflect.defineMetadata(ApiKeyOnly.KEY, true, classRef);
        redis.set.mockResolvedValue(null);

        await expect(guard.canActivate(makeContext())).resolves.toBe(true);
        expect(redis.set).not.toHaveBeenCalled();
      });

      it('still throttles a handler that opts out of an @ApiKeyOnly controller', async () => {
        Reflect.defineMetadata(ApiKeyOnly.KEY, true, classRef);
        Reflect.defineMetadata(ApiKeyOnly.KEY, false, handlerFn);
        redis.set.mockResolvedValue(null);
        redis.pttl.mockResolvedValue(430);

        await expect(guard.canActivate(makeContext())).rejects.toMatchObject({
          status: 429,
        });
      });

      it('still counts a failed key attempt on an @ApiKeyOnly route', async () => {
        Reflect.defineMetadata(ApiKeyOnly.KEY, true, handlerFn);
        authenticator.authenticate.mockRejectedValue(
          new UnauthenticatedError('Invalid API key'),
        );

        await expect(guard.canActivate(makeContext())).rejects.toThrow(
          UnauthorizedException,
        );
        expect(redis.multi).toHaveBeenCalled();
      });

      it('does not throttle session requests', async () => {
        delete request.headers['x-oasm-api-key'];
        signedInAs(Role.USER);

        await guard.canActivate(makeContext());
        expect(redis.set).not.toHaveBeenCalled();
      });
    });

    it('fires touchLastUsed without waiting for it', async () => {
      request.headers['x-oasm-api-key'] = TOKEN;
      authenticator.touchLastUsed.mockReturnValue(new Promise(() => undefined));

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(authenticator.touchLastUsed).toHaveBeenCalledWith(
        'k1',
        expect.any(Date),
      );
    });

    it('swallows a touchLastUsed failure', async () => {
      request.headers['x-oasm-api-key'] = TOKEN;
      authenticator.touchLastUsed.mockRejectedValue(new Error('boom'));

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });

    it('still skips everything on @Public routes', async () => {
      request.headers['x-oasm-api-key'] = 'junk';
      Reflect.defineMetadata('PUBLIC', true, handlerFn);

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(authenticator.authenticate).not.toHaveBeenCalled();
      expect(redis.multi).not.toHaveBeenCalled();
    });

    it('rejects a junk x-oasm-api-key on a non-key route with 401', async () => {
      request.headers['x-oasm-api-key'] = 'x';
      authenticator.authenticate.mockRejectedValue(
        new UnauthenticatedError('Invalid API key'),
      );

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
      expect(request.user).toBeUndefined();
    });
  });

  describe('@ApiKeyOnly routes', () => {
    it('rejects a session request with 401', async () => {
      Reflect.defineMetadata(ApiKeyOnly.KEY, true, handlerFn);
      signedInAs(Role.USER);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
      expect(getSession).not.toHaveBeenCalled();
    });

    it('rejects an unauthenticated request with 401', async () => {
      Reflect.defineMetadata(ApiKeyOnly.KEY, true, classRef);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('admits a valid key', async () => {
      Reflect.defineMetadata(ApiKeyOnly.KEY, true, handlerFn);
      request.headers['x-oasm-api-key'] = 'oasm_abcdefghijkl_x';
      authenticator.authenticate.mockResolvedValue({
        principal: { apiKeyId: 'k1', scopes: [] },
        owner: { id: 'u1', role: Role.USER },
      });

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });
  });

  describe('class-level @Roles is enforced', () => {
    // ROLE_METADATA_KEY is a unique Symbol(), not a global registry symbol, so
    // the metadata must be attached with the very constant the guard reads.
    const applyClassRoles = (...roles: Role[]) =>
      Reflect.defineMetadata(ROLE_METADATA_KEY, roles, classRef);

    it('rejects a non-admin on a class-level @Roles(Role.ADMIN) controller', async () => {
      applyClassRoles(Role.ADMIN);
      signedInAs(Role.USER);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('admits an admin on the same controller', async () => {
      applyClassRoles(Role.ADMIN);
      signedInAs(Role.ADMIN);

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });

    it('leaves unguarded controllers open to any authenticated user', async () => {
      signedInAs(Role.USER);

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });
  });

  describe('session refresh cookie', () => {
    it('forwards the cookies getSession re-issued onto the response', async () => {
      const headers = new Headers();
      headers.append('Set-Cookie', 'better-auth.session=tok.sig; Max-Age=604800');
      headers.append('Set-Cookie', 'other=1');
      signedInAs(Role.USER, headers);

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(response.append).toHaveBeenCalledWith('Set-Cookie', [
        'better-auth.session=tok.sig; Max-Age=604800',
        'other=1',
      ]);
    });

    it('leaves the response alone when no cookie was re-issued', async () => {
      signedInAs(Role.USER, new Headers());

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(response.append).not.toHaveBeenCalled();
    });

    it('forwards a cleared cookie even when the session is rejected', async () => {
      const headers = new Headers();
      headers.append('Set-Cookie', 'better-auth.session=; Max-Age=0');
      getSession.mockResolvedValue({ headers, response: null });

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
      expect(response.append).toHaveBeenCalledWith('Set-Cookie', [
        'better-auth.session=; Max-Age=0',
      ]);
    });
  });

  describe('presence', () => {
    it('records the signed-in user, even when the role check fails', async () => {
      Reflect.defineMetadata(ROLE_METADATA_KEY, [Role.ADMIN], classRef);
      signedInAs(Role.USER);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        ForbiddenException,
      );
      expect(presence.touch).toHaveBeenCalledWith('u1');
    });

    it('does not record an impersonated session', async () => {
      getSession.mockResolvedValue({
        headers: null,
        response: {
          session: { id: 's1', impersonatedBy: 'admin-1' },
          user: { id: 'u1', role: Role.USER },
        },
      });

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(presence.touch).not.toHaveBeenCalled();
    });

    it('does not record a rejected request', async () => {
      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
      expect(presence.touch).not.toHaveBeenCalled();
    });
  });

  it('still blocks unauthenticated requests with no header', async () => {
    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
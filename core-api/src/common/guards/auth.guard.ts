import type { CanActivate, ExecutionContext } from '@nestjs/common';
import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { requestClientIp } from '@/common/config/trusted-proxies';
import { isUnauthenticated } from '@/common/errors/error-checks';
import { clientIpBucket } from '@/common/utils/client-ip-bucket.util';
import { UserPresenceService } from '@/modules/auth/user-presence.service';
import { RedisService } from '@/services/redis/redis.service';
import type { getSession } from 'better-auth/api';
import type { Auth } from 'better-auth/auth';
import { fromNodeHeaders } from 'better-auth/node';
import type { NodeResponse } from '@nestjs/platform-node';
import {
  API_GLOBAL_PREFIX,
  API_KEY_AUTH_FAILURE_LIMIT,
  API_KEY_AUTH_FAILURE_WINDOW_SECONDS,
  API_KEY_HEADER,
  API_KEY_MIN_INTERVAL_MS,
  API_KEY_TOKEN_PREFIX,
  AUTH_INSTANCE_KEY,
  INVALID_API_KEY_MESSAGE,
  ROLE_METADATA_KEY,
} from '../constants/app.constants';
import { ApiKeyOnly } from '../decorators/api-key-access.decorator';
import { Role } from '../enums/enum';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticator,
} from '../interfaces/api-key-principal.interface';
import {
  RequestWithMetadata,
  UserContextPayload,
} from '../interfaces/app.interface';

/**
 * Type representing a valid user session after authentication
 * Excludes null and undefined values from the session return type
 */
export type UserSession = NonNullable<
  Awaited<ReturnType<ReturnType<typeof getSession>>>
>;

const BEARER_PATTERN = /^Bearer\s+(\S+)\s*$/i;

/** Two different API keys in the two headers: no key is chosen, nothing is looked up. */
const AMBIGUOUS_API_KEYS = Symbol('ambiguous-api-keys');

/** Redis key counting wrong-token attempts of one client IP bucket (see clientIpBucket). */
const failureKey = (bucket: string): string => `api-key-auth-fail:${bucket}`;
/** Redis key holding the one-request-per-interval slot of one API key. */
const rateKey = (apiKeyId: string): string => `api-key-rate:${apiKeyId}`;

/**
 * NestJS guard that handles authentication for protected routes
 * Can be configured with @Public() or @Optional() decorators to modify authentication behavior
 *
 * A request presenting an API key (`Authorization: Bearer oasm_…` or the
 * `x-oasm-api-key` header) is authenticated by the key alone and never falls
 * back to a session cookie. Which routes a key may reach is decided afterwards
 * by ApiKeyAccessGuard, and what it may do by WorkspacePermissionGuard.
 *
 * Wrong tokens are counted per client IP bucket, but only after the fact: a
 * valid key always authenticates, so an attacker who sprays wrong tokens from
 * (or spoofs) a victim's address cannot lock the victim's own key out. Past the
 * limit a *failed* attempt is answered 429 instead of 401.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);
  /** The guard is a singleton, so this logs an unresolvable client IP once per process. */
  private warnedUnresolvedClientIp = false;

  constructor(
    @Inject(Reflector)
    private readonly reflector: Reflector,
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
    @Inject(UserPresenceService)
    private readonly presence: UserPresenceService,
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly apiKeys: ApiKeyAuthenticator,
    @Inject(RedisService)
    private readonly redis: RedisService,
  ) {}

  /**
   * Validates if the current request is authenticated
   * Attaches session and user information to the request object
   * @param context - The execution context of the current request
   * @returns True if the request is authorized to proceed, throws an error otherwise
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request: RequestWithMetadata = context.switchToHttp().getRequest();

    // Check disabled paths FIRST — before any session lookup.
    // Disabled paths rely on their own auth and don't need a browser session.
    // Uses prefix match so sub-paths are also excluded.
    const disabledPaths = this.auth.options.disabledPaths
      ?.map((path) => `/${API_GLOBAL_PREFIX}/${path}`) ?? [];
    const isDisabledAuth = disabledPaths.some(
      (p) => request.path === p || request.path.startsWith(p + '/'),
    );

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const isPublic = this.reflector.get('PUBLIC', context.getHandler());
    if (isPublic || isDisabledAuth) return true;

    const apiKeyToken = this.extractApiKeyToken(request);
    if (apiKeyToken === AMBIGUOUS_API_KEYS) {
      await this.rejectFailedAttempt(request);
    } else if (apiKeyToken !== undefined) {
      await this.authenticateWithApiKey(context, request, apiKeyToken);
    } else {
      if (this.isApiKeyOnly(context)) {
        throw new UnauthorizedException();
      }
      const authenticated = await this.authenticateWithSession(context, request);
      if (!authenticated) return true;
    }

    // getAllAndOverride, not get: class-level `@Roles(...)` lives on the
    // constructor, and Reflect.getMetadata on the handler alone never walks up
    // to it — so a controller annotated with @Roles(Role.ADMIN) at class level
    // silently enforced nothing.
    const rolesAccepted = this.reflector.getAllAndOverride<Role[] | undefined>(
      ROLE_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );

    const userRole = request.user?.role;
    if (userRole) {
      this.validateUserRole(rolesAccepted, userRole);
    }
    return true;
  }

  /**
   * The raw API key the request presents, or undefined when it presents none.
   * A Bearer token without the `oasm_` prefix is some other credential and is
   * ignored; two different keys in the two headers are ambiguous.
   */
  private extractApiKeyToken(
    request: RequestWithMetadata,
  ): string | typeof AMBIGUOUS_API_KEYS | undefined {
    const authorization = request.headers.authorization;
    const bearer =
      typeof authorization === 'string'
        ? BEARER_PATTERN.exec(authorization)?.[1]
        : undefined;
    const fromBearer = bearer?.startsWith(API_KEY_TOKEN_PREFIX)
      ? bearer
      : undefined;

    const headerValue = request.headers[API_KEY_HEADER];
    const fromHeader =
      typeof headerValue === 'string' && headerValue.trim() !== ''
        ? headerValue.trim()
        : undefined;

    if (fromBearer && fromHeader && fromBearer !== fromHeader) {
      return AMBIGUOUS_API_KEYS;
    }
    return fromBearer ?? fromHeader;
  }

  /**
   * Whether the matched route is marked @ApiKeyOnly (the MCP routes). The handler
   * overrides the class, so a class-level mark covers its handlers too.
   */
  private isApiKeyOnly(context: ExecutionContext): boolean {
    return (
      this.reflector.getAllAndOverride(ApiKeyOnly, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }

  /**
   * Authenticates by API key only: the key first, then, on REST routes, the
   * 1 request/second/key throttle (@ApiKeyOnly MCP routes are not throttled). A wrong token is counted against the client IP afterwards (see
   * rejectFailedAttempt); a valid key is never held back by that counter. Sets
   * `request.apiKey` and `request.user`; never `request.session` and never
   * presence, since a key is not a person at a screen.
   */
  private async authenticateWithApiKey(
    context: ExecutionContext,
    request: RequestWithMetadata,
    token: string,
  ): Promise<void> {
    const now = new Date();
    let result: Awaited<ReturnType<ApiKeyAuthenticator['authenticate']>>;
    try {
      result = await this.apiKeys.authenticate(token, now);
    } catch (error) {
      if (!isUnauthenticated(error)) throw error;
      return this.rejectFailedAttempt(request);
    }
    const { principal, owner } = result;

    // MCP clients send several requests back to back (initialize, initialized,
    // tools/list), so the per-second throttle is for the REST API only. The
    // failed-attempt limiter, the key checks and the MCP session caps still apply.
    if (!this.isApiKeyOnly(context)) {
      await this.assertWithinRateLimit(context, principal.apiKeyId);
    }

    request.apiKey = principal;
    request.user = owner;

    // Fire and forget: the update is throttled in the authenticator and must
    // not delay or fail the request.
    void this.apiKeys.touchLastUsed(principal.apiKeyId, now).catch((error) => {
      this.logger.warn(
        `Failed to record last use of API key ${principal.apiKeyId}: ${String(error)}`,
      );
    });
  }

  /**
   * Answers a failed key attempt: 401 Invalid API key, or 429 once the client
   * IP bucket has sent more than API_KEY_AUTH_FAILURE_LIMIT wrong tokens in the
   * window (the first LIMIT failures are 401, the next one is 429). Never
   * returns.
   */
  private async rejectFailedAttempt(request: RequestWithMetadata): Promise<never> {
    if (await this.recordFailure(request)) {
      throw new HttpException(
        'Too many failed API key attempts',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw new UnauthorizedException(INVALID_API_KEY_MESSAGE);
  }

  /**
   * Counts one failed attempt against the client IP bucket and reports whether
   * the bucket is now over the limit. One MULTI does `SET key 0 EX window NX`
   * then `INCR key`, so the counter can never exist without its ttl. No
   * accounting (and false) when the client IP cannot be resolved, rather than
   * pooling every such client into one shared bucket, and when Redis fails: it
   * fails open.
   */
  private async recordFailure(request: RequestWithMetadata): Promise<boolean> {
    const bucket = clientIpBucket(requestClientIp(request));
    if (!bucket) {
      if (!this.warnedUnresolvedClientIp) {
        this.warnedUnresolvedClientIp = true;
        this.logger.warn(
          'Cannot resolve the client IP of an API key request, failed attempts are not rate limited. Check TRUSTED_PROXIES.',
        );
      }
      return false;
    }

    const key = failureKey(bucket);
    try {
      const results = await this.redis.client
        .multi()
        .set(key, 0, 'EX', API_KEY_AUTH_FAILURE_WINDOW_SECONDS, 'NX')
        .incr(key)
        .exec();
      const [incrError, failures] = results?.[1] ?? [null, undefined];
      if (incrError || typeof failures !== 'number') {
        this.logger.warn(
          `Could not record failed API key attempt: ${String(incrError ?? 'pipeline discarded')}`,
        );
        return false;
      }
      return failures > API_KEY_AUTH_FAILURE_LIMIT;
    } catch (error) {
      this.logger.warn(
        `Could not record failed API key attempt: ${String(error)}`,
      );
      return false;
    }
  }

  /**
   * One request per API_KEY_MIN_INTERVAL_MS per key, no total cap: the first
   * request claims `api-key-rate:<id>` with SET NX PX, one that finds the slot
   * taken is answered 429 with Retry-After in whole seconds. Fails open on
   * Redis errors so an outage does not take the whole API down.
   */
  private async assertWithinRateLimit(
    context: ExecutionContext,
    apiKeyId: string,
  ): Promise<void> {
    const key = rateKey(apiKeyId);
    let claimed: boolean;
    let remainingMs = API_KEY_MIN_INTERVAL_MS;
    try {
      claimed =
        (await this.redis.client.set(
          key,
          '1',
          'PX',
          API_KEY_MIN_INTERVAL_MS,
          'NX',
        )) === 'OK';
      if (!claimed) {
        const pttl = await this.redis.client.pttl(key);
        if (pttl > 0) remainingMs = pttl;
      }
    } catch (error) {
      this.logger.warn(
        `API key rate limiter unavailable, allowing request: ${String(error)}`,
      );
      return;
    }
    if (claimed) return;

    context
      .switchToHttp()
      .getResponse<NodeResponse>()
      .setHeader('Retry-After', String(Math.ceil(remainingMs / 1000)));
    throw new HttpException(
      'API key rate limit exceeded',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Resolves the browser session. Returns false for an `@Optional()` route
   * with no session (the request proceeds anonymously), true once a session
   * and user are attached; throws 401 otherwise.
   */
  private async authenticateWithSession(
    context: ExecutionContext,
    request: RequestWithMetadata,
  ): Promise<boolean> {
    const { headers: authHeaders, response: currentSession } =
      await this.auth.api.getSession({
        headers: fromNodeHeaders(request.headers),
        returnHeaders: true,
      });

    // getSession extends a session last refreshed over a day ago and re-issues
    // its cookie. An in-process call drops that Set-Cookie unless it is copied
    // onto the response, and the browser cookie would then still expire seven
    // days after it was issued while the session itself lives on.
    const setCookies = authHeaders?.getSetCookie() ?? [];
    if (setCookies.length) {
      context
        .switchToHttp()
        .getResponse<NodeResponse>()
        .append('Set-Cookie', setCookies);
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const isOptional = this.reflector.get('OPTIONAL', context.getHandler());
    if (isOptional && !currentSession) return false;

    if (!currentSession) {
      throw new UnauthorizedException();
    }

    // Before the role check: a forbidden request still means the user is
    // online. An admin impersonating the user does not.
    const { impersonatedBy } = currentSession.session as {
      impersonatedBy?: string | null;
    };
    request.session = { ...currentSession.session, impersonatedBy };
    if (currentSession.user) {
      request.user = currentSession.user as UserContextPayload;
    }
    if (currentSession.user && !impersonatedBy) {
      this.presence.touch(currentSession.user.id);
    }
    return true;
  }

  private validateUserRole(
    rolesAccepted: Role[] | undefined,
    userRole: string,
  ) {
    if (
      rolesAccepted?.length &&
      !(rolesAccepted as string[]).includes(userRole)
    ) {
      throw new ForbiddenException(`Role ${userRole} cannot access`);
    }
  }
}

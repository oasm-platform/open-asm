import { resolveTrustedOrigins } from '@/common/config/allowed-origins';
import { API_GLOBAL_PREFIX, AUTH_INSTANCE_KEY, CACHE_STATIC_RESOURCE } from '@/common/constants/app.constants';
import { DomainExceptionFilter } from '@/common/filters/domain-exception.filter';
import { ApiKeyAccessGuard } from '@/common/guards/api-key-access.guard';
import { AuthGuard } from '@/common/guards/auth.guard';
import { API_KEY_AUTHENTICATOR } from '@/common/interfaces/api-key-principal.interface';
import { requestIdMiddleware } from '@/common/middleware/request-id.middleware';
import { UserPresenceService } from '@/modules/auth/user-presence.service';
import { RedisService } from '@/services/redis/redis.service';
import { I18nValidationExceptionFilter, I18nValidationPipe } from 'nestjs-i18n';
import { Reflector } from '@nestjs/core';
import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication, NodeResponse } from '@nestjs/platform-node';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import * as path from 'path';
import { parseQuery } from './query-parser';
import { serveTechnologyIcons } from './serve-technology-icons';

/**
 * Creates the HTTP adapter `main.ts` and the e2e harness both boot on, so the
 * options below are exercised by the tests too.
 *
 * - Query strings are parsed by `parseQuery` (qs, like Express' "extended"
 *   parser), so `?ids=a&ids=b` and `?filter[x]=1` keep arriving as an array
 *   and a nested object (the adapter's default parser keeps `filter[x]` as a
 *   flat key).
 * - Route parameters may be up to 256 characters instead of the adapter's
 *   default 100: some are user-chosen names (e.g. `mcp-configs/:name`) with no
 *   length limit of their own, and a longer one would get a 414.
 */
export function createHttpAdapter(): NodeAdapter {
  return new NodeAdapter({
    querystringParser: parseQuery,
    maxParamLength: 256,
  });
}

/**
 * Applies the HTTP layer every request goes through: request-id propagation,
 * static assets, CORS, the global auth guard, cookie parsing, compression,
 * validation, and the `/api` prefix.
 *
 * Extracted from `main.ts` so the e2e harness boots the exact same chain the
 * production server does. A test that re-derives this configuration is testing
 * a router that no deployment runs — the guard/prefix/pipe drift between
 * `main.ts` and a hand-written spec bootstrap is silent and produces false
 * confidence.
 *
 * Deliberately excludes everything that belongs to the *process* rather than
 * the request, so a test can boot it safely:
 *   - the Swagger/Scalar document and the `.open-api/open-api.json` write
 *     (that file is generated and git-tracked — a test run must not dirty it),
 *   - the gRPC microservice, which binds a fixed port and would collide with a
 *     locally running API,
 *   - `app.listen`.
 */
export function configureApp(app: NestNodeApplication): void {
  // First in the chain so every downstream middleware/guard/handler and the
  // audit log share the same requestId (X-Request-Id round-trip).
  app.use(requestIdMiddleware);

  // Before `/api/static/`, which is a prefix of it.
  serveTechnologyIcons(
    app,
    path.join(__dirname, '..', '..', 'resources', 'webappanalyzer', 'images', 'icons'),
  );

  app.useStaticAssets(path.join(__dirname, '..', '..', 'public'), {
    prefix: '/api/static/',
    setHeaders: (res: NodeResponse) => {
      res.set('Cache-Control', `max-age=${CACHE_STATIC_RESOURCE}, no-transform`);
    },
  });

  // Only trusted origins get CORS headers, so no other site can read
  // responses made with a user's session. The console reaches the API through
  // its own origin (nginx, or the Vite proxy in development); it still has to
  // be listed in TRUSTED_ORIGINS when opened over plain http off localhost,
  // for better-auth's origin check (see trustedRequestOrigins).
  app.enableCors({
    origin: resolveTrustedOrigins(),
    credentials: true,
  });

  // Configure global guards. Order matters: AuthGuard authenticates (session
  // or API key) and sets request.apiKey, which ApiKeyAccessGuard then reads to
  // keep API keys off routes that are not marked @ApiKeyAccess().
  const reflector = app.get(Reflector);
  app.useGlobalGuards(
    new AuthGuard(
      reflector,
      app.get(AUTH_INSTANCE_KEY),
      app.get(UserPresenceService),
      app.get(API_KEY_AUTHENTICATOR),
      app.get(RedisService),
    ),
    new ApiKeyAccessGuard(reflector),
  );

  // Configure cookie parser
  app.use(cookieParser());

  // Compress responses — skip SSE streams to preserve real-time streaming
  app.use(
    compression({
      filter: (req, res) => {
        const contentType = res.getHeader('Content-Type');
        if (contentType && contentType.toString().includes('text/event-stream')) {
          return false;
        }
        return compression.filter(req, res);
      },
    }),
  );

  // Domain errors thrown by services, and client-caused database errors,
  // answered with the status and body Nest gives its own HTTP exceptions
  app.useGlobalFilters(new DomainExceptionFilter(app.getHttpAdapter()));

  // Configure global validation (messages come from src/i18n/<lang>/validation.json)
  app.useGlobalPipes(
    new I18nValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new I18nValidationExceptionFilter({ detailedErrors: false }),
  );

  // Configure global prefix
  app.setGlobalPrefix(API_GLOBAL_PREFIX, {
    exclude: [`/${API_GLOBAL_PREFIX}/auth/{*path}`, '/'],
  });
}

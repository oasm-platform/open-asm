import {
  AFTER_HOOK_KEY,
  AUTH_INSTANCE_KEY,
  AUTH_MODULE_OPTIONS_KEY,
  BEFORE_HOOK_KEY,
  HOOK_KEY,
} from '@/common/constants/app.constants';
import type {
  DynamicModule,
  MiddlewareConsumer,
  NestModule,
  OnModuleInit,
  Provider,
} from '@nestjs/common';
import { Global, Inject, Logger, Module } from '@nestjs/common';
import {
  APP_FILTER,
  DiscoveryModule,
  DiscoveryService,
  HttpAdapterHost,
  MetadataScanner,
} from '@nestjs/core';
import { type Auth } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { toNodeHandler } from 'better-auth/node';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { APIErrorExceptionFilter } from '../../common/filters/api-error-exception-filter';
import { SkipBodyParsingMiddleware } from '../../common/middleware/skip-body-parsing.middleware';
import { auth } from './auth';
import { AuthService } from './auth.service';
import { PasswordConfirmationController } from './password-confirmation.controller';
import { PasswordConfirmationHook } from './password-confirmation.hook';
import { PasswordConfirmationService } from './password-confirmation.service';
import { UserPresenceService } from './user-presence.service';

/**
 * Configuration options for the AuthModule
 */
type AuthModuleOptions = {
  disableExceptionFilter?: boolean;
  disableTrustedOriginsCors?: boolean;
  disableBodyParser?: boolean;
};

const HOOKS = [
  { metadataKey: BEFORE_HOOK_KEY, hookType: 'before' as const },
  { metadataKey: AFTER_HOOK_KEY, hookType: 'after' as const },
];

/**
 * NestJS module that integrates the Auth library with NestJS applications.
 * Provides authentication middleware, hooks, and exception handling.
 */
@Global()
@Module({
  imports: [DiscoveryModule],
})
export class AuthModule implements NestModule, OnModuleInit {
  private logger = new Logger(AuthModule.name);
  constructor(
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
    @Inject(DiscoveryService)
    private discoveryService: DiscoveryService,
    @Inject(MetadataScanner)
    private metadataScanner: MetadataScanner,
    @Inject(HttpAdapterHost)
    private readonly adapter: HttpAdapterHost,
    @Inject(AUTH_MODULE_OPTIONS_KEY)
    private readonly options: AuthModuleOptions,
  ) {}

  onModuleInit() {
    // Setup hooks
    if (!this.auth.options.hooks) return;

    const providers = this.discoveryService
      .getProviders()
      .filter(
        ({ metatype }) => metatype && Reflect.getMetadata(HOOK_KEY, metatype),
      );

    for (const provider of providers) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const providerPrototype = Object.getPrototypeOf(provider.instance);

      const methods = this.metadataScanner.getAllMethodNames(providerPrototype);

      for (const method of methods) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
        const providerMethod = providerPrototype[method];
        this.setupHooks(providerMethod, provider.instance);
      }
    }
  }

  configure(consumer: MiddlewareConsumer) {
    const trustedOrigins = this.auth.options.trustedOrigins;
    // function-based trustedOrigins requires a Request (from web-apis) object to evaluate, which is not available in NestJS (we only have a express Request object)
    // if we ever need this, take a look at better-call which show an implementation for this
    const isNotFunctionBased = trustedOrigins && Array.isArray(trustedOrigins);

    if (!this.options.disableTrustedOriginsCors && isNotFunctionBased) {
      this.adapter.httpAdapter.enableCors({
        origin: trustedOrigins,
        methods: ['GET', 'POST', 'PUT', 'DELETE'],
        credentials: true,
      });
    } else if (
      trustedOrigins &&
      !this.options.disableTrustedOriginsCors &&
      !isNotFunctionBased
    ) {
      throw new Error(
        'Function-based trustedOrigins not supported in NestJS. Use string array or disable CORS with disableTrustedOriginsCors: true.',
      );
    }

    if (!this.options.disableBodyParser) {
      consumer.apply(SkipBodyParsingMiddleware).forRoutes('{*path}');
    }

    const basePath = this.getBasePath();

    const handler = toNodeHandler(this.auth);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    this.adapter.httpAdapter
      .getInstance()
      // little hack to ignore any global prefix
      // for now i'll just not support a global prefix
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      .use(`${basePath}/*splat`, (req: NodeRequest, res: NodeResponse) => {
        //Temporary fix basePath for better-call
        req.url = req.originalUrl;
        req.baseUrl = '';

        return handler(req, res);
      });
    this.logger.log(
      `AuthModule initialized BetterAuth on '${basePath}/*splat'`,
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  private setupHooks(providerMethod: Function, instance: unknown) {
    if (!this.auth.options.hooks) return;

    for (const { metadataKey, hookType } of HOOKS) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const hookPath = Reflect.getMetadata(metadataKey, providerMethod);
      if (!hookPath) continue;

      const originalHook = this.auth.options.hooks[hookType];
      this.auth.options.hooks[hookType] = createAuthMiddleware(async (ctx) => {
        if (originalHook) {
          // The hook runs with returnHeaders true from the dispatcher; ask it
          // for the bare response so a short-circuit is not double-wrapped or
          // dropped before provider hooks run.
          const result = await originalHook({ ...ctx, returnHeaders: false });
          if (result) return result;
        }

        if (hookPath === ctx.path) {
          // Bound to the provider so hooks can use their injected services
          await providerMethod.call(instance, ctx);
        }
      });
    }
  }

  private getBasePath(): string {
    // Get basePath from options or use default
    let basePath = this.auth.options.basePath ?? '/api/auth';

    // Ensure basePath starts with /
    if (!basePath.startsWith('/')) {
      basePath = `/${basePath}`;
    }

    // Ensure basePath doesn't end with /
    if (basePath.endsWith('/')) {
      basePath = basePath.slice(0, -1);
    }

    return basePath;
  }

  /**
   * Static factory method to create and configure the AuthModule.
   * @param auth - The Auth instance to use
   * @param options - Configuration options for the module
   */
  static forRoot(options: AuthModuleOptions = {}): DynamicModule {
    const authInstance = auth;
    const providers: Provider[] = [
      {
        provide: AUTH_INSTANCE_KEY,
        useValue: authInstance,
      },
      {
        provide: AUTH_MODULE_OPTIONS_KEY,
        useValue: options,
      },
      AuthService,
      UserPresenceService,
      PasswordConfirmationService,
      PasswordConfirmationHook,
    ];

    if (!options.disableExceptionFilter) {
      providers.push({
        provide: APP_FILTER,
        useClass: APIErrorExceptionFilter,
      });
    }

    return {
      global: true,
      module: AuthModule,
      controllers: [PasswordConfirmationController],
      providers,
      exports: [
        {
          provide: AUTH_INSTANCE_KEY,
          useValue: authInstance,
        },
        {
          provide: AUTH_MODULE_OPTIONS_KEY,
          useValue: options,
        },
        AuthService,
        UserPresenceService,
        PasswordConfirmationService,
      ],
    };
  }
}

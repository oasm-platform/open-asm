import { PasswordConfirmationGuard } from '@/common/guards/password-confirmation.guard';
import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import {
  PUBLISH_EVENT_KEY,
  type PublishEventConfig,
} from '@/modules/event-bridge/publishing/publish-event.decorator';
import { redactSecrets } from '@/modules/event-bridge/publishing/redact-secrets';
import type { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { WorkspaceCreditsEnabledGuard } from '@/modules/workspace-credits/workspace-credits-enabled.guard';
import type {
  CreditGrant,
  CreditTransactionDetail,
  WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import { RequestMethod } from '@nestjs/common';
import type { ArgumentMetadata, Type } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { I18nValidationPipe } from 'nestjs-i18n';
import type { Repository } from 'typeorm';
import { AdminWorkspaceCreditsService } from './admin-workspace-credits.service';
import { AdminWorkspacesController } from './admin-workspaces.controller';
import {
  CreateCreditGrantDto,
  CreditGrantParamsDto,
  RevokeCreditGrantDto,
} from './dto/admin-workspace-credits.dto';

const WORKSPACE_ID = '0b9a4c3e-6f0a-4a0e-9d0c-1f2e3d4c5b6a';
const ADMIN_ID = '5d3f0c1a-1111-4222-8333-444455556666';
const NOW = new Date('2027-01-15T14:30:00.000Z');
const EXPIRES = new Date('2027-07-14T14:30:00.000Z');

const GRANT: CreditGrant = {
  id: 'grant-1',
  workspaceId: WORKSPACE_ID,
  category: 'bonus',
  amount: 1000,
  remaining: 1000,
  startsAt: NOW,
  expiresAt: EXPIRES,
  revokedAt: null,
  transactionId: 'tx-1',
  createdAt: NOW,
};

const TRANSACTION: CreditTransactionDetail = {
  id: 'tx-1',
  workspaceId: WORKSPACE_ID,
  type: 'grant',
  status: 'posted',
  amount: 1000,
  balanceAfter: 1000,
  idempotencyKey: 'admin:welcome',
  sourceTransactionId: null,
  grantCategory: 'bonus',
  grantStartsAt: NOW,
  grantExpiresAt: EXPIRES,
  reason: 'welcome',
  rejectReason: null,
  metadata: { ticket: 'T-1' },
  createdBy: ADMIN_ID,
  createdAt: NOW,
  postedAt: NOW,
  allocations: [{ grantId: 'grant-1', amount: 1000 }],
};

const BALANCE = {
  metered: true,
  available: 1000,
  monthlyAllowance: 0,
  periodAnchor: NOW,
  periodStart: NOW,
  periodEnd: EXPIRES,
} as const;

function setup({ exists = true }: { exists?: boolean } = {}) {
  const calls: string[] = [];
  const manager = { name: 'transaction-manager' };
  const port = {
    isEnabled: jest.fn(() => true),
    getBalance: jest.fn().mockResolvedValue(BALANCE),
    requestGrant: jest.fn().mockImplementation(() => {
      calls.push('requestGrant');
      return Promise.resolve({ ...TRANSACTION, status: 'pending' });
    }),
    applyNow: jest.fn().mockImplementation(() => {
      calls.push('applyNow');
      return Promise.resolve(BALANCE);
    }),
    getTransaction: jest.fn().mockResolvedValue(TRANSACTION),
    listGrants: jest.fn().mockResolvedValue([GRANT]),
    listTransactions: jest
      .fn()
      .mockResolvedValue({ data: [TRANSACTION], nextCursor: null }),
    revokeGrant: jest.fn().mockResolvedValue({ balance: BALANCE, creditsRevoked: 400 }),
  };
  const workspaces = {
    existsBy: jest.fn().mockResolvedValue(exists),
    manager: {
      transaction: jest.fn(
        async (work: (m: typeof manager) => Promise<unknown>) => {
          const result = await work(manager);
          calls.push('commit');
          return result;
        },
      ),
    },
  };
  const service = new AdminWorkspaceCreditsService(
    workspaces as unknown as Repository<Workspace>,
    port as unknown as WorkspaceCreditsPort,
  );
  const controller = new AdminWorkspacesController(
    {} as never,
    {} as never,
    service,
  );
  return { port, workspaces, manager, service, controller, calls };
}

const grantBody = (): CreateCreditGrantDto => ({
  amount: 1000,
  reason: 'welcome',
  idempotencyKey: 'welcome',
  expiresInDays: 180,
});

describe('admin workspace credits', () => {
  describe('unknown workspace', () => {
    it.each([
      [
        'balance',
        (c: AdminWorkspacesController) =>
          c.getCredits({ id: WORKSPACE_ID }, {}),
      ],
      [
        'transactions',
        (c: AdminWorkspacesController) =>
          c.getCreditTransactions({ id: WORKSPACE_ID }, { limit: 50 }),
      ],
      [
        'grant',
        (c: AdminWorkspacesController) =>
          c.grantCredits({ id: WORKSPACE_ID }, grantBody(), ADMIN_ID),
      ],
      [
        'revoke',
        (c: AdminWorkspacesController) =>
          c.revokeCreditGrant(
            { id: WORKSPACE_ID, grantId: 'grant-1' },
            {},
            ADMIN_ID,
          ),
      ],
    ])('%s is a 404 and touches no credits', async (_, call) => {
      const { controller, port, workspaces } = setup({ exists: false });

      await expect(call(controller)).rejects.toThrow(
        new NotFoundError('Workspace not found'),
      );
      expect(workspaces.existsBy).toHaveBeenCalledWith({ id: WORKSPACE_ID });
      for (const operation of [
        port.getBalance,
        port.listGrants,
        port.listTransactions,
        port.requestGrant,
        port.revokeGrant,
      ]) {
        expect(operation).not.toHaveBeenCalled();
      }
    });
  });

  it('answers the balance and the grants of the workspace', async () => {
    const { controller, port } = setup();

    const credits = await controller.getCredits(
      { id: WORKSPACE_ID },
      { includeClosed: true },
    );

    expect(credits.balance).toEqual(BALANCE);
    expect(credits.grants.map((grant) => grant.id)).toEqual(['grant-1']);
    expect(port.listGrants).toHaveBeenCalledWith(WORKSPACE_ID, {
      includeClosed: true,
    });
  });

  it('shows platform admins who made a transaction, but not its key', async () => {
    const { controller, port } = setup();

    const page = await controller.getCreditTransactions(
      { id: WORKSPACE_ID },
      { limit: 50 },
    );

    expect(port.listTransactions).toHaveBeenCalledWith(WORKSPACE_ID, {
      limit: 50,
    });
    expect(page.data[0]).toMatchObject({
      createdBy: ADMIN_ID,
      metadata: { ticket: 'T-1' },
    });
    expect(page.data[0]).not.toHaveProperty('idempotencyKey');
  });

  describe('granting', () => {
    it('requests a bonus grant in a transaction and posts it after commit', async () => {
      const { controller, port, manager, calls } = setup();

      const result = await controller.grantCredits(
        { id: WORKSPACE_ID },
        grantBody(),
        ADMIN_ID,
      );

      expect(port.requestGrant).toHaveBeenCalledWith(manager, {
        workspaceId: WORKSPACE_ID,
        amount: 1000,
        category: 'bonus',
        reason: 'welcome',
        idempotencyKey: 'admin:welcome',
        actorId: ADMIN_ID,
        expiresInDays: 180,
      });
      expect(calls).toEqual(['requestGrant', 'commit', 'applyNow']);
      expect(port.applyNow).toHaveBeenCalledWith(WORKSPACE_ID);
      expect(port.getTransaction).toHaveBeenCalledWith(WORKSPACE_ID, 'tx-1');
      expect(port.listGrants).toHaveBeenCalledWith(WORKSPACE_ID, {
        category: 'bonus',
        includeClosed: true,
      });
      expect(result).toMatchObject({
        workspaceId: WORKSPACE_ID,
        balance: BALANCE,
        grant: { id: 'grant-1', expiresAt: EXPIRES },
      });
    });

    it('keeps an admin key apart from the system keys', async () => {
      const { controller, port } = setup();

      await controller.grantCredits(
        { id: WORKSPACE_ID },
        { ...grantBody(), idempotencyKey: 'plan:2027-01-15T14:30:00.000Z' },
        ADMIN_ID,
      );

      expect(port.requestGrant).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          idempotencyKey: 'admin:plan:2027-01-15T14:30:00.000Z',
        }),
      );
    });

    it('passes an absolute expiry and a start date on', async () => {
      const { controller, port } = setup();
      const body = grantBody();
      delete body.expiresInDays;

      await controller.grantCredits(
        { id: WORKSPACE_ID },
        { ...body, startsAt: NOW, expiresAt: EXPIRES },
        ADMIN_ID,
      );

      expect(port.requestGrant).toHaveBeenCalledWith(expect.anything(), {
        workspaceId: WORKSPACE_ID,
        amount: 1000,
        category: 'bonus',
        reason: 'welcome',
        idempotencyKey: 'admin:welcome',
        actorId: ADMIN_ID,
        startsAt: NOW,
        expiresAt: EXPIRES,
      });
    });

    it('answers 409 when the grant was rejected', async () => {
      const { controller, port } = setup();
      port.getTransaction.mockResolvedValue({
        ...TRANSACTION,
        status: 'rejected',
        rejectReason: 'not-metered',
      });

      await expect(
        controller.grantCredits({ id: WORKSPACE_ID }, grantBody(), ADMIN_ID),
      ).rejects.toThrow(
        new ConflictError('The credit grant was rejected: not-metered'),
      );
    });

    it('answers 409 when the port records nothing for the workspace', async () => {
      const { controller, port } = setup();
      port.requestGrant.mockResolvedValue(null);

      await expect(
        controller.grantCredits({ id: WORKSPACE_ID }, grantBody(), ADMIN_ID),
      ).rejects.toThrow(
        new ConflictError('The credit grant was rejected: not-metered'),
      );
      expect(port.applyNow).not.toHaveBeenCalled();
    });

    it('answers 409 rather than a missing grant while it is still pending', async () => {
      const { controller, port } = setup();
      port.getTransaction.mockResolvedValue({
        ...TRANSACTION,
        status: 'pending',
      });
      port.listGrants.mockResolvedValue([]);

      await expect(
        controller.grantCredits({ id: WORKSPACE_ID }, grantBody(), ADMIN_ID),
      ).rejects.toBeInstanceOf(ConflictError);
    });
  });

  describe('revoking', () => {
    const params = { id: WORKSPACE_ID, grantId: 'grant-1' };

    beforeEach(() => jest.useFakeTimers({ now: NOW }));
    afterEach(() => jest.useRealTimers());

    it('revokes with the admin as actor and reports what was taken', async () => {
      const { controller, port } = setup();
      // Less than the grant held when read: a debit got in first
      port.revokeGrant.mockResolvedValue({ balance: BALANCE, creditsRevoked: 250 });
      port.listGrants.mockResolvedValue([{ ...GRANT, remaining: 0, revokedAt: NOW }]);

      const result = await controller.revokeCreditGrant(
        params,
        { reason: 'abuse' },
        ADMIN_ID,
      );

      expect(port.revokeGrant).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_ID,
        grantId: 'grant-1',
        reason: 'abuse',
        actorId: ADMIN_ID,
      });
      expect(result).toMatchObject({
        workspaceId: WORKSPACE_ID,
        balance: BALANCE,
        creditsRevoked: 250,
        grant: { id: 'grant-1', remaining: 0, revokedAt: NOW },
      });
    });

    it('reports 0 when the revocation took nothing', async () => {
      const { controller, port } = setup();
      port.revokeGrant.mockResolvedValue({ balance: BALANCE, creditsRevoked: 0 });

      await expect(
        controller.revokeCreditGrant(params, {}, ADMIN_ID),
      ).resolves.toMatchObject({ creditsRevoked: 0 });
    });

    it('leaves an unknown grant to the port to refuse', async () => {
      const { controller, port } = setup();
      port.listGrants.mockResolvedValue([]);
      port.revokeGrant.mockRejectedValue(new NotFoundError());

      await expect(
        controller.revokeCreditGrant(params, {}, ADMIN_ID),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});

const handler = (name: keyof AdminWorkspacesController) =>
  AdminWorkspacesController.prototype[name];

describe('admin credit routes', () => {
  it.each([
    ['getCredits', RequestMethod.GET, ':id/credits'],
    ['getCreditTransactions', RequestMethod.GET, ':id/credits/transactions'],
    ['grantCredits', RequestMethod.POST, ':id/credits/grants'],
    [
      'revokeCreditGrant',
      RequestMethod.POST,
      ':id/credits/grants/:grantId/revoke',
    ],
  ] as const)('%s is served at its path', (name, method, path) => {
    expect(Reflect.getMetadata(METHOD_METADATA, handler(name))).toBe(method);
    expect(Reflect.getMetadata(PATH_METADATA, handler(name))).toBe(path);
  });

  it.each(['getCredits', 'getCreditTransactions'] as const)(
    '%s is hidden while nothing is metered',
    (name) => {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler(name))).toEqual([
        WorkspaceCreditsEnabledGuard,
      ]);
    },
  );

  it.each(['grantCredits', 'revokeCreditGrant'] as const)(
    '%s is hidden while nothing is metered, else asks for the password',
    (name) => {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler(name))).toEqual([
        WorkspaceCreditsEnabledGuard,
        PasswordConfirmationGuard,
      ]);
    },
  );
});

type PublishEventMetadata = { event: { name: string } } & PublishEventConfig;

const auditConfig = (name: 'grantCredits' | 'revokeCreditGrant') =>
  new Reflector().get<PublishEventMetadata>(PUBLISH_EVENT_KEY, handler(name));

describe('admin credit audit events', () => {
  const result = {
    workspaceId: WORKSPACE_ID,
    balance: BALANCE,
    grant: GRANT,
    creditsRevoked: 400,
  };

  it.each(['grantCredits', 'revokeCreditGrant'] as const)(
    '%s is workspace.updated of the changed workspace',
    (name) => {
      const config = auditConfig(name);

      expect(config.event.name).toBe('workspace.updated');
      expect(config.workspaceId?.(result)).toBe(WORKSPACE_ID);
      expect(config.resourceId?.(result)).toBe(WORKSPACE_ID);
      expect(config.metadata?.({}, result)).toEqual({
        platformAdmin: true,
        creditGrantId: 'grant-1',
      });
      // A failed call has no result
      expect(config.workspaceId?.(undefined)).toBeUndefined();
      expect(config.resourceId?.(undefined)).toBeUndefined();
    },
  );

  it('records the amounts, the expiry and the reason of a grant', () => {
    const changes = auditConfig('grantCredits').changes?.(
      { ...grantBody(), reason: '  welcome  ' },
      result,
    );

    expect(changes).toEqual({
      creditsGranted: { after: 1000 },
      creditsExpireAt: { after: EXPIRES.toISOString() },
      creditsReason: { after: 'welcome' },
      creditsAvailable: { after: 1000 },
    });
    expect(redactSecrets(changes)).toEqual(changes);
  });

  it('records the amount and the reason of a revoke', () => {
    const changes = auditConfig('revokeCreditGrant').changes?.(
      { reason: 'abuse' },
      result,
    );

    expect(changes).toEqual({
      creditsRevoked: { after: 400 },
      creditsReason: { after: 'abuse' },
      creditsAvailable: { after: 1000 },
    });
    expect(redactSecrets(changes)).toEqual(changes);
  });

  it('records a revoke sent without a body', () => {
    expect(
      auditConfig('revokeCreditGrant').changes?.(undefined, result),
    ).toEqual({
      creditsRevoked: { after: 400 },
      creditsAvailable: { after: 1000 },
    });
  });
});

/** The pipe of `configureApp`. */
const validate = <T>(
  metatype: Type<T>,
  value: unknown,
  type: ArgumentMetadata['type'] = 'body',
): Promise<T> =>
  new I18nValidationPipe({ whitelist: true, transform: true }).transform(value, {
    type,
    metatype,
  }) as Promise<T>;

const rejected = async (metatype: Type, value: object): Promise<string[]> => {
  const error = (await validate(metatype, value).then(
    () => ({ errors: [] }),
    (e: unknown) => e,
  )) as { errors: { property: string }[] };
  return error.errors.map((item) => item.property);
};

describe('CreateCreditGrantDto', () => {
  const body = {
    amount: 1000,
    reason: 'welcome',
    idempotencyKey: 'welcome',
    expiresInDays: 180,
  };
  const without = (key: keyof typeof body) => {
    const copy: Partial<typeof body> = { ...body };
    delete copy[key];
    return copy;
  };

  it('accepts a relative expiry, trims text and drops unknown fields', async () => {
    const dto = await validate(CreateCreditGrantDto, {
      ...body,
      reason: '  welcome  ',
      category: 'plan',
    });

    expect({ ...dto }).toEqual(body);
  });

  it('accepts an absolute expiry and a start date', async () => {
    const dto = await validate(CreateCreditGrantDto, {
      ...without('expiresInDays'),
      startsAt: '2027-01-15T14:30:00.000Z',
      expiresAt: '2027-07-14T14:30:00.000Z',
    });

    expect(dto.startsAt).toEqual(NOW);
    expect(dto.expiresAt).toEqual(EXPIRES);
  });

  it('refuses a body without an expiry', async () => {
    await expect(
      rejected(CreateCreditGrantDto, without('expiresInDays')),
    ).resolves.toEqual(['expiresAt']);
  });

  it('refuses both kinds of expiry', async () => {
    await expect(
      rejected(CreateCreditGrantDto, {
        ...body,
        expiresAt: '2027-07-14T14:30:00.000Z',
      }),
    ).resolves.toContain('expiresInDays');
  });

  it.each(['amount', 'reason', 'idempotencyKey'] as const)(
    'requires %s',
    async (property) => {
      await expect(
        rejected(CreateCreditGrantDto, without(property)),
      ).resolves.toEqual([property]);
    },
  );

  it.each([
    ['amount', 0],
    ['amount', 1.5],
    ['amount', '1000'],
    ['amount', 1_000_000_001],
    ['reason', '   '],
    ['reason', 'x'.repeat(501)],
    ['idempotencyKey', ''],
    // The `admin:` prefix has to fit in the 200 characters of the column
    ['idempotencyKey', 'x'.repeat(195)],
    ['expiresInDays', 0],
    ['expiresInDays', 1.5],
    ['startsAt', 'today'],
  ])('refuses %s=%j', async (property, value) => {
    await expect(
      rejected(CreateCreditGrantDto, { ...body, [property]: value }),
    ).resolves.toEqual([property]);
  });

  it('accepts the longest idempotency key', async () => {
    await expect(
      rejected(CreateCreditGrantDto, {
        ...body,
        idempotencyKey: 'x'.repeat(194),
      }),
    ).resolves.toEqual([]);
  });
});

describe('RevokeCreditGrantDto', () => {
  it.each([undefined, {}, { reason: 'abuse' }])('accepts %j', async (value) => {
    await expect(
      validate(RevokeCreditGrantDto, value),
    ).resolves.toBeDefined();
  });

  it('bounds the reason', async () => {
    await expect(
      rejected(RevokeCreditGrantDto, { reason: 'x'.repeat(501) }),
    ).resolves.toEqual(['reason']);
  });
});

describe('CreditGrantParamsDto', () => {
  it('keeps both ids, which must be uuids', async () => {
    const params = { id: WORKSPACE_ID, grantId: ADMIN_ID };

    await expect(
      validate(CreditGrantParamsDto, params, 'param'),
    ).resolves.toMatchObject(params);
    await expect(
      rejected(CreditGrantParamsDto, { id: WORKSPACE_ID, grantId: 'x' }),
    ).resolves.toEqual(['grantId']);
  });
});

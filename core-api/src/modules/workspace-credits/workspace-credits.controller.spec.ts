import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import { NotFoundException, RequestMethod } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { I18nValidationPipe } from 'nestjs-i18n';
import type { ArgumentMetadata, Type } from '@nestjs/common';
import {
  ListCreditGrantsQueryDto,
  ListCreditTransactionsQueryDto,
} from './dto/workspace-credits.dto';
import { WorkspaceCreditsEnabledGuard } from './workspace-credits-enabled.guard';
import { WorkspaceCreditsController } from './workspace-credits.controller';
import { CreditBalanceDto } from './dto/workspace-credits.dto';
import type {
  CreditGrant,
  CreditTransactionDetail,
  WorkspaceCreditsPort,
} from './workspace-credits.port';

const WORKSPACE_ID = '0b9a4c3e-6f0a-4a0e-9d0c-1f2e3d4c5b6a';
const AT = new Date('2027-01-15T14:30:00.000Z');

const GRANT: CreditGrant = {
  id: 'grant-1',
  workspaceId: WORKSPACE_ID,
  category: 'bonus',
  amount: 1000,
  remaining: 400,
  startsAt: AT,
  expiresAt: AT,
  revokedAt: null,
  transactionId: 'tx-1',
  createdAt: AT,
};

const TRANSACTION: CreditTransactionDetail = {
  id: 'tx-1',
  workspaceId: WORKSPACE_ID,
  type: 'grant',
  status: 'posted',
  amount: 1000,
  balanceAfter: 1000,
  idempotencyKey: 'admin:secret-key',
  sourceTransactionId: null,
  grantCategory: 'bonus',
  grantStartsAt: AT,
  grantExpiresAt: AT,
  reason: 'welcome',
  rejectReason: null,
  metadata: { internal: 'note' },
  createdBy: 'admin-user',
  createdAt: AT,
  postedAt: AT,
  allocations: [{ grantId: 'grant-1', amount: 1000 }],
};

/** What a workspace member may see of a transaction. */
const MEMBER_FIELDS = [
  'amount',
  'balanceAfter',
  'createdAt',
  'grantCategory',
  'grantExpiresAt',
  'grantStartsAt',
  'id',
  'postedAt',
  'reason',
  'rejectReason',
  'sourceTransactionId',
  'status',
  'type',
];

const fakePort = (enabled: boolean) => ({
  isEnabled: jest.fn(() => enabled),
  getBalance: jest.fn().mockResolvedValue({
    metered: true,
    available: 400,
    monthlyAllowance: 0,
    periodAnchor: AT,
    periodStart: AT,
    periodEnd: AT,
  }),
  listGrants: jest.fn().mockResolvedValue([GRANT]),
  listTransactions: jest
    .fn()
    .mockResolvedValue({ data: [TRANSACTION], nextCursor: 'next' }),
  getTransaction: jest.fn().mockResolvedValue(TRANSACTION),
});

const controllerWith = (port: ReturnType<typeof fakePort>) =>
  new WorkspaceCreditsController(port as unknown as WorkspaceCreditsPort);

const handler = (name: keyof WorkspaceCreditsController) =>
  WorkspaceCreditsController.prototype[name];

describe('WorkspaceCreditsController', () => {
  it('answers only `metered: false` while nothing is metered', async () => {
    const port = fakePort(false);

    await expect(controllerWith(port).getBalance(WORKSPACE_ID)).resolves.toEqual(
      { metered: false },
    );
  });

  it('answers the balance of the workspace of the request', async () => {
    const port = fakePort(true);

    await expect(
      controllerWith(port).getBalance(WORKSPACE_ID),
    ).resolves.toMatchObject({ metered: true, available: 400 });
    expect(port.getBalance).toHaveBeenCalledWith(WORKSPACE_ID);
  });

  it('lists the grants of the workspace without internal fields', async () => {
    const port = fakePort(true);

    const [grant] = await controllerWith(port).listGrants(WORKSPACE_ID, {
      includeClosed: true,
    });

    expect(port.listGrants).toHaveBeenCalledWith(WORKSPACE_ID, {
      includeClosed: true,
    });
    expect(Object.keys(grant).sort()).toEqual([
      'amount',
      'category',
      'createdAt',
      'expiresAt',
      'id',
      'remaining',
      'revokedAt',
      'startsAt',
      'transactionId',
    ]);
  });

  it('does not show members who made a transaction, its key or metadata', async () => {
    const port = fakePort(true);

    const page = await controllerWith(port).listTransactions(WORKSPACE_ID, {
      limit: 50,
    });

    expect(port.listTransactions).toHaveBeenCalledWith(WORKSPACE_ID, {
      limit: 50,
    });
    expect(page.nextCursor).toBe('next');
    expect(Object.keys(page.data[0]).sort()).toEqual(MEMBER_FIELDS);
  });

  it('reads one transaction of the workspace with its allocations', async () => {
    const port = fakePort(true);

    const detail = await controllerWith(port).getTransaction(WORKSPACE_ID, {
      id: 'tx-1',
    });

    expect(port.getTransaction).toHaveBeenCalledWith(WORKSPACE_ID, 'tx-1');
    expect(detail.allocations).toEqual([{ grantId: 'grant-1', amount: 1000 }]);
    expect(Object.keys(detail).sort()).toEqual(
      [...MEMBER_FIELDS, 'allocations'].sort(),
    );
  });

  it.each([
    ['getBalance', '/'],
    ['listGrants', 'grants'],
    ['listTransactions', 'transactions'],
    ['getTransaction', 'transactions/:id'],
  ] as const)('%s is GET %s for members with workspace.read', (name, path) => {
    expect(
      Reflect.getMetadata(PATH_METADATA, WorkspaceCreditsController),
    ).toBe('workspace-credits');
    expect(Reflect.getMetadata(PATH_METADATA, handler(name))).toBe(path);
    expect(Reflect.getMetadata(METHOD_METADATA, handler(name))).toBe(
      RequestMethod.GET,
    );
    expect(new Reflector().get(WorkspacePermissions, handler(name))).toEqual([
      'workspace.read',
    ]);
  });

  it('serves the balance even while nothing is metered', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, handler('getBalance')),
    ).toEqual([WorkspacePermissionGuard]);
  });

  it.each(['listGrants', 'listTransactions', 'getTransaction'] as const)(
    '%s checks the permission, then hides the route while nothing is metered',
    (name) => {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler(name))).toEqual([
        WorkspacePermissionGuard,
        WorkspaceCreditsEnabledGuard,
      ]);
    },
  );
});

describe('WorkspaceCreditsEnabledGuard', () => {
  const guard = (enabled: boolean): CanActivate =>
    new WorkspaceCreditsEnabledGuard(
      fakePort(enabled) as unknown as WorkspaceCreditsPort,
    );
  const context = {} as ExecutionContext;

  it('lets the request through while credits are metered', () => {
    expect(guard(true).canActivate(context)).toBe(true);
  });

  it('answers 404 while nothing is metered', () => {
    expect(() => guard(false).canActivate(context)).toThrow(NotFoundException);
  });
});

/** The pipe of `configureApp`. */
const validateQuery = <T>(metatype: Type<T>, value: object): Promise<T> => {
  const metadata: ArgumentMetadata = { type: 'query', metatype };
  return new I18nValidationPipe({ whitelist: true, transform: true }).transform(
    value,
    metadata,
  ) as Promise<T>;
};

const rejected = async (metatype: Type, value: object): Promise<string[]> => {
  const error = (await validateQuery(metatype, value).then(
    () => ({ errors: [] }),
    (e: unknown) => e,
  )) as { errors: { property: string }[] };
  return error.errors.map((item) => item.property);
};

describe('credit query DTOs', () => {
  it('defaults the page size to 50', async () => {
    await expect(
      validateQuery(ListCreditTransactionsQueryDto, {}),
    ).resolves.toMatchObject({ limit: 50 });
  });

  it('parses every filter and drops unknown ones', async () => {
    const query = await validateQuery(ListCreditTransactionsQueryDto, {
      type: 'debit',
      status: 'posted',
      from: '2027-01-01T00:00:00.000Z',
      to: '2027-02-01',
      cursor: 'abc',
      limit: '100',
      workspaceId: 'other',
    });

    expect({ ...query }).toEqual({
      type: 'debit',
      status: 'posted',
      from: new Date('2027-01-01T00:00:00.000Z'),
      to: new Date('2027-02-01T00:00:00.000Z'),
      cursor: 'abc',
      limit: 100,
    });
  });

  it.each([
    ['type', 'transfer'],
    ['status', 'done'],
    ['from', 'yesterday'],
    ['from', '1'],
    ['to', '2027-13-01'],
    ['cursor', 'x'.repeat(201)],
    ['limit', '0'],
    ['limit', '101'],
    ['limit', '1.5'],
    ['limit', 'ten'],
  ])('refuses %s=%s', async (property, value) => {
    await expect(
      rejected(ListCreditTransactionsQueryDto, { [property]: value }),
    ).resolves.toEqual([property]);
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('reads includeClosed=%s', async (value, expected) => {
    await expect(
      validateQuery(ListCreditGrantsQueryDto, {
        includeClosed: value,
        category: 'plan',
      }),
    ).resolves.toMatchObject({ includeClosed: expected, category: 'plan' });
  });

  it.each([
    ['category', 'gift'],
    ['includeClosed', 'yes'],
  ])('refuses %s=%s', async (property, value) => {
    await expect(
      rejected(ListCreditGrantsQueryDto, { [property]: value }),
    ).resolves.toEqual([property]);
  });
});

describe('CreditBalanceDto', () => {
  it('says that monthlyAllowance is what the next period starts with', () => {
    const property = Reflect.getMetadata(
      'swagger/apiModelProperties',
      CreditBalanceDto.prototype,
      'monthlyAllowance',
    ) as { description?: string };

    expect(property.description).toContain('next period starts with');
  });
});

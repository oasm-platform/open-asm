import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { Reflector } from '@nestjs/core';
import { IssueStatus } from '@/common/enums/enum';
import { IssueRulesController, IssuesController } from './issues.controller';
import { IssuesModule } from './issues.module';

describe('Issues controllers', () => {
  it('registers the rules controller before the issue routes', () => {
    // `/issues/rules` would otherwise be matched by `GET /issues/:id`.
    const controllers = Reflect.getMetadata('controllers', IssuesModule) as unknown[];
    expect(controllers.indexOf(IssueRulesController)).toBeLessThan(
      controllers.indexOf(IssuesController),
    );
  });

  it('passes the caller to the service', async () => {
    const service = {
      getMany: jest.fn(),
      changeStatus: jest.fn(),
    };
    const controller = new IssuesController(service as never);
    const user = { id: 'u-1' } as never;
    await controller.getMany({ mine: true } as never, user, 'ws-1');
    expect(service.getMany).toHaveBeenCalledWith({ mine: true }, 'ws-1', 'u-1');
    await controller.changeStatus(
      'i-1',
      { status: IssueStatus.IN_PROGRESS },
      user,
      'ws-1',
    );
    expect(service.changeStatus).toHaveBeenCalledWith(
      'i-1',
      { status: IssueStatus.IN_PROGRESS },
      'u-1',
      'ws-1',
    );
  });

  it('installs default rules for the caller’s workspace', async () => {
    const rules = { createDefaults: jest.fn() };
    const controller = new IssueRulesController(rules as never);
    await controller.createDefaultRules({ id: 'u-1' } as never, 'ws-1');
    expect(rules.createDefaults).toHaveBeenCalledWith('ws-1', 'u-1');
  });
});

describe('IssuesController API key allow-list', () => {
  const reflector = new Reflector();

  const allowsApiKey = (method: () => unknown): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [method, IssuesController]) === true;

  const handlerNames = (): string[] =>
    Object.getOwnPropertyNames(IssuesController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof IssuesController.prototype[name] === 'function');

  const open = ['getMany', 'create', 'getById', 'update', 'changeStatus', 'addLinks', 'removeLink', 'delete'];

  it.each(open)('%s is open to API keys', (method) => {
    expect(allowsApiKey(IssuesController.prototype[method])).toBe(true);
  });

  it('opens no other route to API keys', () => {
    const opened = handlerNames()
      .filter((name) => allowsApiKey(IssuesController.prototype[name]))
      .sort();

    expect(opened).toEqual([...open].sort());
  });
});

describe('IssueRulesController API key allow-list', () => {
  const reflector = new Reflector();

  it('opens no rule route to API keys', () => {
    const opened = Object.getOwnPropertyNames(IssueRulesController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof IssueRulesController.prototype[name] === 'function')
      .filter(
        (name) =>
          reflector.getAllAndOverride(ApiKeyAccess, [
            IssueRulesController.prototype[name],
            IssueRulesController,
          ]) === true,
      );

    expect(opened).toEqual([]);
  });
});

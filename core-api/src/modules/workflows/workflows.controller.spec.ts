import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { ParseUUIDPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { WorkflowsController } from './workflows.controller';

describe('WorkflowsController API key allow-list', () => {
  const reflector = new Reflector();
  const proto = WorkflowsController.prototype as unknown as Record<string, () => unknown>;
  const openRoutes = ['getManyWorkflows', 'getWorkspaceWorkflow'];

  const allowsApiKey = (name: string): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [proto[name], WorkflowsController]) === true;

  it.each(openRoutes)('%s is open to API keys', (name) => {
    expect(allowsApiKey(name)).toBe(true);
  });

  it.each(['getWorkspaceWorkflow', 'updateWorkflow', 'deleteWorkflow'])(
    '%s validates the :id param as a UUID',
    (name) => {
      const args = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        WorkflowsController,
        name,
      ) as Record<string, { data?: string; pipes: unknown[] }>;
      const idArg = Object.values(args).find((arg) => arg.data === 'id');
      expect(idArg?.pipes).toContain(ParseUUIDPipe);
    },
  );

  it('only the listed routes are open to API keys', () => {
    const open = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof proto[name] === 'function')
      .filter(allowsApiKey)
      .sort();

    expect(open).toEqual([...openRoutes].sort());
  });
});

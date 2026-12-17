import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { Reflector } from '@nestjs/core';
import { CommentsController } from './comments.controller';

describe('CommentsController API key allow-list', () => {
  const reflector = new Reflector();

  const allowsApiKey = (method: () => unknown): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [method, CommentsController]) === true;

  const handlerNames = (): string[] =>
    Object.getOwnPropertyNames(CommentsController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof CommentsController.prototype[name] === 'function');

  const open = ['listIssueComments', 'createIssueComment', 'listVulnerabilityComments', 'createVulnerabilityComment'];

  it.each(open)('%s is open to API keys', (method) => {
    expect(allowsApiKey(CommentsController.prototype[method])).toBe(true);
  });

  it('opens no other route to API keys', () => {
    const opened = handlerNames()
      .filter((name) => allowsApiKey(CommentsController.prototype[name]))
      .sort();

    expect(opened).toEqual([...open].sort());
  });
});

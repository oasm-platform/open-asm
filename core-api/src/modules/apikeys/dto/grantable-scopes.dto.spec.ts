import { GrantableScopesDto } from './grantable-scopes.dto';

const property = (name: string) =>
  Reflect.getMetadata(
    'swagger/apiModelProperties',
    GrantableScopesDto.prototype,
    name,
  ) as Record<string, unknown> | undefined;

describe('GrantableScopesDto', () => {
  it('documents descriptions as a string map, so the client type is { [key: string]: string }', () => {
    expect(property('descriptions')).toMatchObject({
      type: 'object',
      additionalProperties: { type: 'string' },
    });
  });

  it('keeps scopes as a string array and presets as before', () => {
    expect(property('scopes')).toMatchObject({ type: String, isArray: true });
    expect(property('presets')).toBeDefined();
  });

  it('describes the map as keyed by the returned scopes', () => {
    expect(String(property('descriptions')?.description)).toContain('scopes');
  });
});

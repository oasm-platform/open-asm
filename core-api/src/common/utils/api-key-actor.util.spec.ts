import { UNKNOWN_USER_NAME } from '../constants/app.constants';
import type { ApiKeyPrincipal } from '../interfaces/api-key-principal.interface';
import { apiKeyActorMetadata, apiKeyActorName } from './api-key-actor.util';

const principal: ApiKeyPrincipal = {
  apiKeyId: 'key-1',
  publicId: 'abcdefghijkl',
  name: 'CI scanner',
  workspaceId: 'ws-1',
  memberId: 'member-1',
  userId: 'user-1',
  scopes: ['asset.read'],
};

describe('apiKeyActorName', () => {
  it('names the owner and the key: "<user> (API key <name>)"', () => {
    expect(
      apiKeyActorName({ apiKey: principal, user: { name: 'Alice' } }),
    ).toBe('Alice (API key CI scanner)');
  });

  it('falls back to the unknown-user name when the owner record is gone', () => {
    expect(apiKeyActorName({ apiKey: principal })).toBe(
      `${UNKNOWN_USER_NAME} (API key CI scanner)`,
    );
  });

  it('is undefined for a request that did not authenticate with a key', () => {
    expect(apiKeyActorName({ user: { name: 'Alice' } })).toBeUndefined();
  });
});

describe('apiKeyActorMetadata', () => {
  it('is the key id and public id, never the token or the hash', () => {
    expect(apiKeyActorMetadata(principal)).toEqual({
      keyId: 'key-1',
      keyPublicId: 'abcdefghijkl',
    });
  });

  it('is empty without a principal', () => {
    expect(apiKeyActorMetadata(undefined)).toEqual({});
  });

  it('uses names redactSecrets keeps (not apiKey*)', () => {
    expect(Object.keys(apiKeyActorMetadata(principal)).join()).not.toMatch(
      /api.?key/i,
    );
  });
});

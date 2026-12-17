import { getMetadataArgsStorage } from 'typeorm';
import {
  API_KEY_LAST_CHARS_LENGTH,
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_PUBLIC_ID_LENGTH,
} from '../../../common/constants/app.constants';
import { ApiKeyEntity } from './api-key.entity';

describe('ApiKeyEntity columns', () => {
  const column = (name: string) =>
    getMetadataArgsStorage().columns.find(
      (c) => c.target === ApiKeyEntity && c.propertyName === name,
    );

  it('sizes name, publicId and lastChars from the shared constants, as the migration has them (100 / 12 / 3)', () => {
    expect([
      API_KEY_NAME_MAX_LENGTH,
      API_KEY_PUBLIC_ID_LENGTH,
      API_KEY_LAST_CHARS_LENGTH,
    ]).toEqual([100, 12, 3]);
    expect(column('name')?.options).toMatchObject({ type: 'varchar', length: 100 });
    expect(column('publicId')?.options).toMatchObject({ type: 'varchar', length: 12 });
    expect(column('lastChars')?.options).toMatchObject({ type: 'varchar', length: 3 });
  });

  it('stores lastChars as a required varchar(3), matching the migration', () => {
    expect(column('lastChars')?.options).toMatchObject({ type: 'varchar', length: 3 });
    expect(column('lastChars')?.options.nullable).toBeFalsy();
  });

  it('has disabledAt and disabledById as nullable columns and no revoke column, matching the migration', () => {
    expect(column('disabledAt')?.options).toMatchObject({ type: 'timestamp', nullable: true });
    expect(column('disabledById')?.options).toMatchObject({ type: 'uuid', nullable: true });
    expect(column('revokedAt')).toBeUndefined();
    expect(column('revokedById')).toBeUndefined();
  });

  it('links disabledById to users, set to null when the user is deleted', () => {
    const storage = getMetadataArgsStorage();
    const relation = storage.relations.find(
      (r) => r.target === ApiKeyEntity && r.propertyName === 'disabledBy',
    );
    const join = storage.joinColumns.find(
      (j) => j.target === ApiKeyEntity && j.propertyName === 'disabledBy',
    );

    expect(relation?.options).toMatchObject({ onDelete: 'SET NULL', nullable: true });
    expect(join?.name).toBe('disabledById');
  });

  it('indexes nothing on lastChars', () => {
    const indexed = getMetadataArgsStorage()
      .indices.filter((index) => index.target === ApiKeyEntity)
      .flatMap((index) => (Array.isArray(index.columns) ? index.columns : []));

    expect(indexed).not.toContain('lastChars');
  });

  it('keeps secretHash out of the JSON form and lastChars in', () => {
    const entity = Object.assign(new ApiKeyEntity(), {
      secretHash: 'f'.repeat(64),
      lastChars: 'xyz',
    });

    expect(JSON.parse(JSON.stringify(entity))).toEqual({ lastChars: 'xyz' });
  });
});

describe('ApiKeyEntity indexes', () => {
  const indices = () =>
    getMetadataArgsStorage().indices.filter((index) => index.target === ApiKeyEntity);

  // The RebuildApiKeys migration is already applied and has no such index; adding one needs a new migration.
  it('declares no memberId-only index that the applied migration lacks', () => {
    const columns = indices().map((index) => index.columns);

    expect(columns).not.toContainEqual(['memberId']);
    expect(indices().map((index) => index.name)).not.toContain('IDX_api_keys_memberId');
  });

  it('keeps the workspace + member index of the list queries', () => {
    expect(indices().map((index) => index.columns)).toContainEqual(['workspaceId', 'memberId']);
  });
});

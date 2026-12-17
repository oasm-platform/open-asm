import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import {
  API_KEY_BULK_MAX_IDS,
  BulkApiKeyIdsDto,
} from './bulk-api-key-ids.dto';

const messagesOf = async (plain: object) =>
  (await validate(plainToInstance(BulkApiKeyIdsDto, plain))).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

const uuids = (count: number) => Array.from({ length: count }, () => randomUUID());

describe('BulkApiKeyIdsDto', () => {
  it('allows at most 100 ids', () => {
    expect(API_KEY_BULK_MAX_IDS).toBe(100);
  });

  it.each([1, 2, 100])('accepts %s distinct uuids', async (count) => {
    expect(await messagesOf({ ids: uuids(count) })).toEqual([]);
  });

  it('refuses a missing ids field', async () => {
    expect(await messagesOf({})).not.toEqual([]);
  });

  it('refuses an empty list', async () => {
    expect(await messagesOf({ ids: [] })).not.toEqual([]);
  });

  it('refuses more than 100 ids', async () => {
    expect(await messagesOf({ ids: uuids(101) })).not.toEqual([]);
  });

  it('refuses a duplicated id', async () => {
    const [a, b] = uuids(2);
    expect(await messagesOf({ ids: [a, b, a] })).not.toEqual([]);
  });

  it('treats the same uuid in another letter case as a duplicate', async () => {
    const id = randomUUID();
    expect(await messagesOf({ ids: [id, id.toUpperCase()] })).not.toEqual([]);
  });

  it.each([
    ['a non-uuid string', ['not-a-uuid']],
    ['a number', [42]],
    ['null', [null]],
    ['an object', [{ id: randomUUID() }]],
  ])('refuses %s among the ids', async (_label, ids) => {
    expect(await messagesOf({ ids: [randomUUID(), ...ids] })).not.toEqual([]);
  });

  it.each([
    ['a string', randomUUID()],
    ['an object', { 0: randomUUID() }],
    ['null', null],
  ])('refuses ids given as %s instead of a list', async (_label, ids) => {
    expect(await messagesOf({ ids })).not.toEqual([]);
  });
});

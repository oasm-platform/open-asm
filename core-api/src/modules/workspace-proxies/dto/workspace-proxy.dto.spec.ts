import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ProxyProtocol } from '../entities/workspace-proxy.entity';
import {
  CreateWorkspaceProxyDto,
  UpdateWorkspaceProxyDto,
} from './workspace-proxy.dto';

const VALID = {
  name: 'Office egress',
  protocol: ProxyProtocol.HTTP,
  host: 'proxy.example.com',
  port: 8080,
};

const errorProps = async (cls: new () => object, body: object) => {
  const errors = await validate(plainToInstance(cls, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.map((e) => e.property);
};

describe('CreateWorkspaceProxyDto', () => {
  it('accepts a valid body without credentials', async () => {
    expect(await errorProps(CreateWorkspaceProxyDto, VALID)).toEqual([]);
  });

  it('accepts a valid body with credentials', async () => {
    expect(
      await errorProps(CreateWorkspaceProxyDto, {
        ...VALID,
        username: 'user',
        password: 'secret',
      }),
    ).toEqual([]);
  });

  it.each([0, 65536, 1.5, '8080'])('rejects port %j', async (port) => {
    expect(
      await errorProps(CreateWorkspaceProxyDto, { ...VALID, port }),
    ).toEqual(['port']);
  });

  it.each(['localhost', '127.0.0.1', '[::1]', 'evil.com\r\nX: y'])(
    'rejects host %j',
    async (host) => {
      expect(
        await errorProps(CreateWorkspaceProxyDto, { ...VALID, host }),
      ).toEqual(['host']);
    },
  );

  it('rejects an unknown protocol', async () => {
    expect(
      await errorProps(CreateWorkspaceProxyDto, { ...VALID, protocol: 'ftp' }),
    ).toEqual(['protocol']);
  });

  it.each(['', 'x'.repeat(101)])('rejects name of length %#', async (name) => {
    expect(
      await errorProps(CreateWorkspaceProxyDto, { ...VALID, name }),
    ).toEqual(['name']);
  });

  it('rejects missing required fields', async () => {
    expect((await errorProps(CreateWorkspaceProxyDto, {})).sort()).toEqual([
      'host',
      'name',
      'port',
      'protocol',
    ]);
  });

  it('rejects workspaceId in the body under forbidNonWhitelisted', async () => {
    expect(
      await errorProps(CreateWorkspaceProxyDto, {
        ...VALID,
        workspaceId: '123e4567-e89b-12d3-a456-426614174001',
      }),
    ).toEqual(['workspaceId']);
  });

  it('strips workspaceId under the global pipe options (whitelist only)', async () => {
    const dto = plainToInstance(CreateWorkspaceProxyDto, {
      ...VALID,
      workspaceId: '123e4567-e89b-12d3-a456-426614174001',
    });
    expect(await validate(dto, { whitelist: true })).toEqual([]);
    expect(dto).not.toHaveProperty('workspaceId');
  });
});

describe('UpdateWorkspaceProxyDto', () => {
  it('accepts an empty body', async () => {
    expect(await errorProps(UpdateWorkspaceProxyDto, {})).toEqual([]);
  });

  it('accepts clearCredentials', async () => {
    expect(
      await errorProps(UpdateWorkspaceProxyDto, { clearCredentials: true }),
    ).toEqual([]);
  });

  it('validates fields that are present', async () => {
    expect(
      (
        await errorProps(UpdateWorkspaceProxyDto, {
          port: 0,
          host: 'localhost',
          clearCredentials: 'yes',
        })
      ).sort(),
    ).toEqual(['clearCredentials', 'host', 'port']);
  });
});

describe('proxy headers', () => {
  const create = (headers: unknown) =>
    errorProps(CreateWorkspaceProxyDto, { ...VALID, headers });
  const update = (headers: unknown) =>
    errorProps(UpdateWorkspaceProxyDto, { headers });

  it('accepts valid headers, and an entry without a value on update', async () => {
    expect(await create([{ name: 'X-Session', value: 's1' }])).toEqual([]);
    expect(await update([{ name: 'X-Session' }, { name: 'X-B', value: '' }])).toEqual([]);
    expect(await update([])).toEqual([]);
  });

  it.each([
    ['not a list', 'X-A: 1'],
    ['more than 20', Array.from({ length: 21 }, (_, i) => ({ name: `X-H${i}`, value: 'v' }))],
    ['a name that is not an HTTP token', [{ name: 'Bad Name', value: 'v' }]],
    ['a reserved name', [{ name: 'Proxy-Authorization', value: 'v' }]],
    ['a value with a line break', [{ name: 'X-A', value: 'a\r\nB: c' }]],
    ['a value over 1024 characters', [{ name: 'X-A', value: 'a'.repeat(1025) }]],
    ['an unknown key', [{ name: 'X-A', value: 'v', extra: 1 }]],
  ])('rejects %s', async (_, headers) => {
    expect(await create(headers)).toContain('headers');
    expect(await update(headers)).toContain('headers');
  });
});

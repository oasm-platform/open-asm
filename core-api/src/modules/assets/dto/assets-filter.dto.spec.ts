import { plainToInstance } from 'class-transformer';
import { validate, validateSync } from 'class-validator';
import { GetAssetsQueryDto } from './assets.dto';
import { GetTlsQueryDto } from './tls.dto';

const errorsFor = async (
  cls: typeof GetAssetsQueryDto | typeof GetTlsQueryDto,
  filter: string,
) => validate(plainToInstance(cls, { filter }) as object);

describe('filter query param', () => {
  const valid = JSON.stringify({
    logic: 'and',
    items: [{ field: 'host', op: 'contains', value: 'api' }],
  });

  it.each([GetAssetsQueryDto, GetTlsQueryDto])(
    '%p parses a valid JSON filter',
    async (cls) => {
      const dto = plainToInstance(cls, { filter: valid });
      expect(dto.filter).toEqual(JSON.parse(valid));
      expect(await validate(dto as object)).toHaveLength(0);
    },
  );

  it.each([
    ['malformed JSON', '{bad'],
    [
      'unknown field',
      JSON.stringify({
        logic: 'and',
        items: [{ field: 'x', op: 'eq', value: 'a' }],
      }),
    ],
  ])('rejects %s', async (_, filter) => {
    const errors = await errorsFor(GetAssetsQueryDto, filter);
    expect(errors.map((e) => e.property)).toContain('filter');
  });

  const countryFilter = (op: string, value: unknown) =>
    JSON.stringify({ logic: 'and', items: [{ field: 'country', op, value }] });

  it.each([
    ['eq', 'VN'],
    ['neq', 'US'],
    ['in', ['VN', 'US']],
    ['notIn', ['DE']],
  ])('accepts a country %s filter', async (op, value) => {
    const errors = await errorsFor(GetAssetsQueryDto, countryFilter(op, value));
    expect(errors).toHaveLength(0);
  });

  it.each([
    ['contains', 'contains', 'V'],
    ['a lower-case code', 'eq', 'vn'],
    ['an alpha-3 code', 'eq', 'VNM'],
    ['a code with a digit', 'eq', 'V1'],
    ['an empty value', 'eq', ''],
    ['a list with an invalid code', 'in', ['VN', 'xx']],
  ])('rejects a country filter with %s', async (_, op, value) => {
    const errors = await errorsFor(GetAssetsQueryDto, countryFilter(op, value));
    expect(errors.map((e) => e.property)).toContain('filter');
  });
});


describe('free-text and legacy params', () => {
  const invalidProps = async (query: Record<string, unknown>) =>
    (await validate(plainToInstance(GetAssetsQueryDto, query) as object)).map((e) => e.property);
  const cond = (field: string, op: string, value?: unknown) => ({ field, op, ...(value === undefined ? {} : { value }) });
  const treeOf = (...items: unknown[]) => JSON.stringify({ logic: 'and', items });

  it.each([
    ['value', { value: 'a\u0000b' }],
    ['value', { value: 'a'.repeat(256) }],
    ['search', { search: '\u0000' }],
    ['search', { search: 'a'.repeat(256) }],
    ['hosts', { hosts: ['ok', 'a\u0000b'] }],
    ['techs', { techs: 'a'.repeat(256) }],
    ['urls', { urls: Array.from({ length: 51 }, (_, i) => `https://e.com/${i}`) }],
    ['tlsHosts', { tlsHosts: '\u0001' }],
  ])('rejects unsafe %s', async (property, query) => {
    expect(await invalidProps(query)).toContain(property);
  });

  it.each([
    ['ports', { ports: 'abc' }],
    ['ports', { ports: ['80', '70000'] }],
    ['ports', { ports: '-1' }],
    ['statusCodes', { statusCodes: 'x' }],
    ['statusCodes', { statusCodes: ['200', '2000'] }],
    ['ipAddresses', { ipAddresses: 'fe80::1%25eth0' }],
    ['ipAddresses', { ipAddresses: 'fe80::1%eth0' }],
    ['ipAddresses', { ipAddresses: 'not-an-ip' }],
  ])('rejects the legacy %s that would fail at the cast', async (property, query) => {
    expect(await invalidProps(query)).toContain(property);
  });

  it('accepts what the legacy params always accepted', async () => {
    expect(
      await invalidProps({
        value: 'api',
        search: 'api',
        hosts: ['a.example.com', 'b.example.com'],
        ports: ['80', '443'],
        ipAddresses: ['10.0.0.1', '2001:db8::1'],
        techs: 'nginx:1.2',
        urls: 'https://e.com/a b',
        statusCodes: ['200', '404'],
        tlsHosts: '*.example.com',
        isNew: 'true',
      }),
    ).toEqual([]);
  });

  describe('combined with the filter tree', () => {
    // 7 legacy arrays + isNew = 8 conditions
    const allLegacy = {
      hosts: 'a.example.com', ports: '80', ipAddresses: '10.0.0.1', techs: 'nginx',
      urls: 'https://e.com', statusCodes: '200', tlsHosts: 'a.example.com', isNew: 'true',
    };
    const cheap = (n: number) => Array.from({ length: n }, () => cond('port', 'eq', '80'));

    it('counts the legacy conditions against the 20-condition cap', async () => {
      expect(await invalidProps({ ...allLegacy, filter: treeOf(...cheap(12)) })).toEqual([]);
      expect(await invalidProps({ ...allLegacy, filter: treeOf(...cheap(13)) })).toContain('filter');
    });

    it('counts the expensive legacy conditions against the expensive cap', async () => {
      // legacy: ip, tech, url, statusCode, tlsHost, isNew are expensive (6); host and port are not
      expect(await invalidProps({ ...allLegacy, filter: treeOf(cond('port', 'eq', '80')) })).toEqual([]);
      expect(await invalidProps({ ...allLegacy, filter: treeOf(cond('tag', 'exists')) })).toContain('filter');
    });

    it('the filter alone keeps its own cap', async () => {
      const heavy = (n: number) => Array.from({ length: n }, () => cond('tag', 'exists'));
      expect(await invalidProps({ filter: treeOf(...heavy(6)) })).toEqual([]);
      expect(await invalidProps({ filter: treeOf(...heavy(7)) })).toContain('filter');
    });
  });
});

describe('request hardening shared by the asset lists', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const errorsOf = (cls: typeof GetAssetsQueryDto | typeof GetTlsQueryDto, body: unknown) =>
    validateSync(plainToInstance(cls, body) as object).map((e) => e.property);

  describe.each([
    ['GetAssetsQueryDto', GetAssetsQueryDto],
    ['GetTlsQueryDto', GetTlsQueryDto],
  ])('%s', (_name, cls) => {
    it('accepts a valid request', () => {
      expect(
        errorsOf(cls, {
          targetIds: [ID],
          startDate: '2026-01-01',
          endDate: '2026-01-31',
          sortOrder: 'DESC',
          page: '2',
          limit: '100',
        }),
      ).toEqual([]);
    });

    it.each([
      ['a non-uuid target', { targetIds: 'abc' }, 'targetIds'],
      ['a non-uuid among targets', { targetIds: [ID, 'nope'] }, 'targetIds'],
      ['sortOrder sideways', { sortOrder: 'sideways' }, 'sortOrder'],
      ['a lower-case sortOrder', { sortOrder: 'desc' }, 'sortOrder'],
      ['limit 101', { limit: '101' }, 'limit'],
      ['limit 0', { limit: '0' }, 'limit'],
      ['page 1e300', { page: '1e300' }, 'page'],
      ['startDate Feb 30', { startDate: '2026-02-30' }, 'startDate'],
      ['endDate Feb 30', { endDate: '2026-02-30' }, 'endDate'],
      ['startDate as a week date', { startDate: '2026-W01-1' }, 'startDate'],
      ['endDate as an ordinal date', { endDate: '2026-031' }, 'endDate'],
      ['endDate as free text', { endDate: 'tomorrow' }, 'endDate'],
      ['endDate with a space separator', { endDate: '2026-01-31 10:00:00' }, 'endDate'],
      ['an array endDate', { endDate: ['2026-01-31', '2026-02-01'] }, 'endDate'],
    ])('rejects %s', (_label, body, property) => {
      expect(errorsOf(cls, body)).toEqual([property]);
    });

    it.each([
      ['a UTC datetime', '2026-01-01T10:00:00Z'],
      ['a zone-less datetime', '2026-01-01T10:00:00'],
    ])('still accepts %s for startDate and endDate (the endDate bound is built safely)', (_label, value) => {
      expect(errorsOf(cls, { startDate: value, endDate: value })).toEqual([]);
    });
  });

  it('the TLS list validates its cert host filter like any free text', () => {
    expect(errorsOf(GetTlsQueryDto, { hosts: ['a.example.com'] })).toEqual([]);
    expect(errorsOf(GetTlsQueryDto, { hosts: ['a\u0000b'] })).toEqual(['hosts']);
    expect(errorsOf(GetTlsQueryDto, { hosts: ['a\u202Eb'] })).toEqual(['hosts']);
    expect(errorsOf(GetTlsQueryDto, { hosts: ['a'.repeat(256)] })).toEqual(['hosts']);
    expect(errorsOf(GetTlsQueryDto, { hosts: Array.from({ length: 51 }, (_, i) => `h${i}`) })).toEqual(['hosts']);
  });
});

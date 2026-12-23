import { Logger } from '@nestjs/common';
import { open } from '@oschwald/maxminddb';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { GeoDatabase } from './geo-database';
import { GeoProviderUnavailableError } from './geo-ip.errors';

// The real library; single tests replace the result of `open`
jest.mock('@oschwald/maxminddb', () => {
  const actual = jest.requireActual<{ open: typeof open }>('@oschwald/maxminddb');
  return { ...actual, open: jest.fn(actual.open) };
});

const FIXTURES = resolve(__dirname, '../../../test/fixtures/geoip');
const CITY = 'dbip-city-lite.mmdb';
const ASN = 'dbip-asn-lite.mmdb';

describe('GeoDatabase', () => {
  let root: string;
  let dir: string;
  let warn: jest.SpyInstance;
  const databases: GeoDatabase[] = [];

  const install = (name: string) =>
    copyFileSync(join(FIXTURES, name === CITY ? 'GeoLite2-City-Test.mmdb' : 'GeoLite2-ASN-Test.mmdb'), join(dir, name));

  function build() {
    const database = new GeoDatabase({
      get: (key: string) => (key === 'GEOIP_DB_DIR' ? dir : undefined),
    } as never);
    databases.push(database);
    return database;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'geo-database-'));
    dir = join(root, 'geoip');
    mkdirSync(dir);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });

  afterEach(() => {
    // Windows cannot delete a mapped file
    databases.splice(0).forEach((database) => database.onModuleDestroy());
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('answers per address, in order, from both databases', async () => {
    install(CITY);
    install(ASN);

    const [london, telstra, japan, unknown] = await build().lookup([
      '81.2.69.142',
      '1.128.0.0',
      '2001:218::1',
      '10.0.0.1',
    ]);

    expect(london.city?.city?.names.en).toBe('London');
    expect(london.asn).toBeNull();
    expect(telstra.city).toBeNull();
    expect(telstra.asn?.autonomous_system_number).toBe(1221);
    expect(japan.city?.country?.iso_code).toBe('JP');
    expect(unknown).toEqual({ city: null, asn: null });
  });

  it('finds an IPv4-mapped address under its IPv4 network', async () => {
    install(CITY);
    install(ASN);

    const [mapped] = await build().lookup(['::ffff:81.2.69.142']);

    expect(mapped.city?.country?.iso_code).toBe('GB');
  });

  it.each([
    ['no file', []],
    ['only the city file', [CITY]],
    ['only the ASN file', [ASN]],
  ])('is unavailable with %s: half an answer would be stored as the whole one', async (_label, files) => {
    files.forEach(install);

    await expect(build().lookup(['81.2.69.142'])).rejects.toBeInstanceOf(GeoProviderUnavailableError);
  });

  it('is unavailable with a corrupt file', async () => {
    install(CITY);
    writeFileSync(join(dir, ASN), 'not a database');

    await expect(build().lookup(['81.2.69.142'])).rejects.toBeInstanceOf(GeoProviderUnavailableError);
  });

  it('lets the API start without the files, and says once how to get them', async () => {
    const database = build();

    await expect(database.onModuleInit()).resolves.toBeUndefined();
    await database.lookup(['81.2.69.142']).catch(() => undefined);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('task geoip:sync'));
  });

  it('does not name the directory in the error a caller may show', async () => {
    const error = await build()
      .lookup(['81.2.69.142'])
      .catch((e: unknown) => e);

    expect((error as Error).message).not.toContain(dir);
  });

  it('picks the files up later, trying at most every 30 seconds', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const database = build();
    await database.onModuleInit();
    install(CITY);
    install(ASN);

    clock.mockReturnValue(1_029_999);
    await expect(database.lookup(['81.2.69.142'])).rejects.toBeInstanceOf(GeoProviderUnavailableError);

    clock.mockReturnValue(1_030_000);
    const [london] = await database.lookup(['81.2.69.142']);
    expect(london.city?.country?.iso_code).toBe('GB');
  });

  it('opens the files once for concurrent lookups', async () => {
    install(CITY);
    install(ASN);
    const database = build();
    const open = jest.spyOn(database as unknown as { openReaders: () => Promise<unknown> }, 'openReaders');

    await Promise.all([1, 2, 3].map(() => database.lookup(['81.2.69.142'])));

    expect(open).toHaveBeenCalledTimes(1);
  });

  it('reports the month the databases were built as its version', async () => {
    install(CITY);
    install(ASN);

    // Build date in the fixture: 2026-10-22
    await expect(build().version()).resolves.toBe('2026-10');
  });

  it('has no version without the files', async () => {
    await expect(build().version()).resolves.toBeNull();
  });

  it('treats databases with an unreadable build date as damaged', async () => {
    const reader = { metadata: { buildEpoch: new Date(NaN) }, get: jest.fn(), close: jest.fn() };
    jest.mocked(open).mockResolvedValueOnce(reader as never).mockResolvedValueOnce(reader as never);
    const database = build();

    await expect(database.version()).resolves.toBeNull();
    await expect(database.version()).resolves.toBeNull();
    await expect(database.lookup(['81.2.69.142'])).rejects.toBeInstanceOf(GeoProviderUnavailableError);
    expect(reader.close).toHaveBeenCalledTimes(2);
  });

  it('is unavailable, and stays closed, after shutdown', async () => {
    install(CITY);
    install(ASN);
    const database = build();
    await database.onModuleInit();

    database.onModuleDestroy();

    await expect(database.lookup(['81.2.69.142'])).rejects.toBeInstanceOf(GeoProviderUnavailableError);
  });
});

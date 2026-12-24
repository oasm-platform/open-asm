import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { main, previousMonth, syncGeoip } from './sync-geoip.mjs';

const CITY = 'dbip-city-lite.mmdb';
const ASN = 'dbip-asn-lite.mmdb';
const MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');

/** Bytes that pass for an mmdb file: some data, then the metadata marker. */
const database = (label) =>
  Buffer.concat([Buffer.from(label.padEnd(64, '.')), MARKER, Buffer.from('meta')]);

let dir;
let server;
let baseUrl;
let requests;
/** Path -> Buffer (200), a status number, or a list of either, one per request. */
let routes;

beforeEach(async () => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'geoip-sync-')), 'data');
  requests = [];
  routes = {};
  server = http.createServer((req, res) => {
    requests.push(req.url);
    let answer = routes[req.url] ?? 404;
    if (Array.isArray(answer)) answer = answer.length > 1 ? answer.shift() : answer[0];
    if (typeof answer === 'number') {
      res.writeHead(answer, answer === 302 ? { location: '/elsewhere' } : {}).end();
    } else {
      res.writeHead(200, { 'content-length': answer.length }).end(answer);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const url = (kind, month) => `/dbip-${kind}-lite-${month}.mmdb.gz`;

function publish(month, label = month) {
  routes[url('city', month)] = gzipSync(database(`city ${label}`));
  routes[url('asn', month)] = gzipSync(database(`asn ${label}`));
}

const sync = (options = {}) =>
  syncGeoip({
    dir,
    baseUrl,
    month: '2026-12',
    minBytes: { city: 10, asn: 10 },
    retryDelayMs: 1,
    log: () => {},
    ...options,
  });

const read = (name) => fs.readFileSync(path.join(dir, name));
const leftovers = () => fs.readdirSync(dir).filter((name) => name.includes('.tmp'));

describe('previousMonth', () => {
  test('goes back one month, across the year boundary too', () => {
    assert.equal(previousMonth('2026-12'), '2026-11');
    assert.equal(previousMonth('2027-01'), '2026-12');
  });
});

describe('syncGeoip', () => {
  test('downloads, unpacks and records both databases', async () => {
    publish('2026-12');

    const result = await sync();

    assert.deepEqual(result, { status: 'downloaded', month: '2026-12' });
    assert.deepEqual(read(CITY), database('city 2026-12'));
    assert.deepEqual(read(ASN), database('asn 2026-12'));
    const source = JSON.parse(read('SOURCE.json'));
    assert.equal(source.month, '2026-12');
    assert.match(source.license, /CC BY 4\.0/);
    assert.match(source.files[CITY].sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(leftovers(), []);
  });

  test('does nothing, network included, when both files are there', async () => {
    publish('2026-12');
    await sync();
    requests.length = 0;

    const result = await sync();

    assert.equal(result.status, 'present');
    assert.deepEqual(requests, []);
  });

  test('downloads again when one file is missing', async () => {
    publish('2026-12');
    await sync();
    fs.rmSync(path.join(dir, ASN), { force: true });

    assert.equal((await sync()).status, 'downloaded');
    assert.deepEqual(read(ASN), database('asn 2026-12'));
  });

  test('replaces existing files with force', async () => {
    publish('2026-12', 'old');
    await sync();
    publish('2026-12', 'new');

    await sync({ force: true });

    assert.deepEqual(read(CITY), database('city new'));
    assert.deepEqual(read(ASN), database('asn new'));
  });

  test('falls back to the previous month when this one is not published', async () => {
    publish('2026-11');

    assert.deepEqual(await sync(), { status: 'downloaded', month: '2026-11' });
  });

  test('takes both files from the same month', async () => {
    publish('2026-11');
    routes[url('city', '2026-12')] = gzipSync(database('city 2026-12'));

    await sync();

    assert.deepEqual(read(CITY), database('city 2026-11'));
    assert.deepEqual(read(ASN), database('asn 2026-11'));
  });

  test('goes back one month only', async () => {
    publish('2026-10');

    await assert.rejects(sync(), /2026-12.*2026-11/);
  });

  test('retries a server error, and does not take an older month for it', async () => {
    publish('2026-11');
    publish('2026-12');
    routes[url('city', '2026-12')] = [503, gzipSync(database('city 2026-12'))];
    assert.equal((await sync()).month, '2026-12');

    routes[url('city', '2026-12')] = 503;
    await assert.rejects(sync({ force: true }), /503/);
    assert.ok(!requests.includes(url('city', '2026-11')));
  });

  test('refuses a redirect', async () => {
    publish('2026-12');
    routes[url('city', '2026-12')] = 302;

    await assert.rejects(sync());
    assert.ok(!requests.includes('/elsewhere'));
  });

  for (const [label, body] of [
    ['a truncated archive', () => gzipSync(database('city')).subarray(0, 40)],
    ['a file that is not gzip', () => Buffer.from('<html>maintenance</html>')],
    ['an archive without the mmdb marker', () => gzipSync(Buffer.alloc(200, 'x'))],
    ['a file that is too small', () => gzipSync(MARKER.subarray(0, 5))],
  ]) {
    test(`keeps the old files when the download is ${label}`, async () => {
      publish('2026-12', 'old');
      await sync();
      publish('2026-12', 'new');
      routes[url('asn', '2026-12')] = body();

      await assert.rejects(sync({ force: true }));

      // The city download was fine, but the pair is replaced together or not at all
      assert.deepEqual(read(CITY), database('city old'));
      assert.deepEqual(read(ASN), database('asn old'));
      assert.deepEqual(leftovers(), []);
    });
  }

  test('stops at the size limits, packed and unpacked', async () => {
    publish('2026-12');
    await assert.rejects(sync({ maxPackedBytes: 20 }), /larger than/);

    // A small archive that unpacks to a lot
    routes[url('city', '2026-12')] = gzipSync(Buffer.alloc(1_000_000));
    await assert.rejects(sync({ maxUnpackedBytes: 10_000 }), /larger than/);
    assert.deepEqual(leftovers(), []);
  });

  test('refuses a malformed month before any request', async () => {
    await assert.rejects(sync({ month: '../../x' }), /YYYY-MM/);
    assert.deepEqual(requests, []);
  });
});

describe('main', () => {
  const run = (argv) => main(argv, { dir, baseUrl, month: '2026-12', retryDelayMs: 1, log: () => {} });

  test('fails when the data cannot be fetched', async () => {
    assert.equal(await run([]), 1);
  });

  test('only warns with --optional', async () => {
    assert.equal(await run(['--optional']), 0);
  });

  test('refuses an unknown flag', async () => {
    assert.equal(await run(['--optional', '--froce']), 1);
    assert.deepEqual(requests, []);
  });
});

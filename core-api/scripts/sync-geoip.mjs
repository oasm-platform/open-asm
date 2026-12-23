/**
 * Downloads the DB-IP Lite City and ASN databases that core-api reads
 * (src/services/geo-ip/geo-database.ts).
 *
 *   task geoip:sync                 # only when a file is missing
 *   task geoip:sync -- --force      # get the newest data (stop the API first on Windows)
 *   task geoip:sync -- --optional   # a failed download is a warning, not an error
 *
 * Environment: GEOIP_DB_DIR (default core-api/.geoip), GEOIP_DB_MONTH (YYYY-MM,
 * default the current month).
 *
 * Node built-ins only: the Docker build runs this before any dependency is
 * installed.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';

const BASE_URL = 'https://download.db-ip.com/free';
const DEFAULT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.geoip');

const FILES = { city: 'dbip-city-lite.mmdb', asn: 'dbip-asn-lite.mmdb' };
/** The real files are about 125 MB and 10 MB: far less means a broken release. */
const MIN_BYTES = { city: 20_000_000, asn: 1_000_000 };
const MAX_PACKED_BYTES = 300_000_000;
const MAX_UNPACKED_BYTES = 600_000_000;

const ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** Starts the metadata section, within the last 128 KiB of every mmdb file. */
const METADATA_MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');
const METADATA_MAX_BYTES = 128 * 1024;

/** The month has no such file (404): not worth a retry, an older month may do. */
class NotPublishedError extends Error {}

export function previousMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return number === 1 ? `${year - 1}-12` : `${year}-${String(number - 1).padStart(2, '0')}`;
}

const currentMonth = () => new Date().toISOString().slice(0, 7);

function limitBytes(max, label) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      total += chunk.length;
      done(total > max ? new Error(`${label} is larger than ${max} bytes`) : null, chunk);
    },
  });
}

function assertMmdb(file, minBytes) {
  const { size } = fs.statSync(file);
  if (size < minBytes) throw new Error(`Not a complete database: ${size} bytes, expected at least ${minBytes}`);
  const tail = Buffer.alloc(Math.min(size, METADATA_MAX_BYTES));
  const descriptor = fs.openSync(file, 'r');
  try {
    fs.readSync(descriptor, tail, 0, tail.length, size - tail.length);
  } finally {
    fs.closeSync(descriptor);
  }
  if (!tail.includes(METADATA_MARKER)) throw new Error('Not an mmdb file: no metadata marker');
}

/** Downloads and unpacks one archive into `target`; resolves to its SHA-256. */
async function download(url, target, { minBytes, maxPackedBytes, maxUnpackedBytes }) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) throw new NotPublishedError(`${url} is not published`);
    throw new Error(`${url} answered ${response.status}`);
  }
  const hash = createHash('sha256');
  await pipeline(
    response.body,
    limitBytes(maxPackedBytes, 'The archive'),
    createGunzip(),
    limitBytes(maxUnpackedBytes, 'The unpacked database'),
    new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    fs.createWriteStream(target),
  );
  assertMmdb(target, minBytes);
  return hash.digest('hex');
}

async function downloadWithRetry(url, target, options) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await download(url, target, options);
    } catch (error) {
      if (error instanceof NotPublishedError || attempt >= ATTEMPTS) throw error;
      options.log(`${error.message}; retrying`);
      await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs * attempt));
    }
  }
}

function install(temporary, target) {
  // A process that maps the file dies when it is changed in place: make that
  // hard, and only ever swap whole files. Windows cannot rename over a
  // read-only file.
  if (process.platform !== 'win32') fs.chmodSync(temporary, 0o444);
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
      throw new Error(`${target} is in use: stop the API, then run this again`, { cause: error });
    }
    throw error;
  }
}

/**
 * Makes sure both databases are in `dir`. They always come from the same
 * month, and existing files are only replaced once both downloads are good.
 */
export async function syncGeoip({
  dir = DEFAULT_DIR,
  baseUrl = BASE_URL,
  month = currentMonth(),
  force = false,
  minBytes = MIN_BYTES,
  maxPackedBytes = MAX_PACKED_BYTES,
  maxUnpackedBytes = MAX_UNPACKED_BYTES,
  retryDelayMs = 2_000,
  log = console.log,
} = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error(`The month must be YYYY-MM, got "${month}"`);
  }
  const kinds = Object.keys(FILES);
  if (!force && kinds.every((kind) => fs.existsSync(path.join(dir, FILES[kind])))) {
    return { status: 'present' };
  }

  fs.mkdirSync(dir, { recursive: true });
  const months = [month, previousMonth(month)];
  const temporary = Object.fromEntries(
    kinds.map((kind) => [kind, path.join(dir, `${FILES[kind]}.${process.pid}.tmp`)]),
  );
  try {
    for (const candidate of months) {
      const files = {};
      try {
        for (const kind of kinds) {
          const url = `${baseUrl}/dbip-${kind}-lite-${candidate}.mmdb.gz`;
          log(`Downloading ${url}`);
          const sha256 = await downloadWithRetry(url, temporary[kind], {
            minBytes: minBytes[kind],
            maxPackedBytes,
            maxUnpackedBytes,
            retryDelayMs,
            log,
          });
          files[FILES[kind]] = { url, sha256 };
        }
      } catch (error) {
        if (error instanceof NotPublishedError) {
          log(error.message);
          continue;
        }
        throw error;
      }
      for (const kind of kinds) install(temporary[kind], path.join(dir, FILES[kind]));
      const source = {
        name: 'DB-IP Lite (City, ASN)',
        attribution: 'IP Geolocation by DB-IP, https://db-ip.com',
        license: 'CC BY 4.0, https://creativecommons.org/licenses/by/4.0/',
        changes: 'none (unpacked and renamed)',
        month: candidate,
        files,
      };
      fs.writeFileSync(path.join(dir, 'SOURCE.json'), `${JSON.stringify(source, null, 2)}\n`);
      return { status: 'downloaded', month: candidate };
    }
    throw new Error(`DB-IP Lite is published for neither ${months.join(' nor ')}`);
  } finally {
    for (const file of Object.values(temporary)) fs.rmSync(file, { force: true });
  }
}

/** Resolves to the exit code. */
export async function main(argv, options = {}) {
  const log = options.log ?? console.log;
  const unknown = argv.filter((flag) => !['--force', '--optional'].includes(flag));
  if (unknown.length > 0) {
    log(`Unknown option: ${unknown.join(' ')} (known: --force, --optional)`);
    return 1;
  }
  try {
    const result = await syncGeoip({ ...options, force: argv.includes('--force') });
    log(
      result.status === 'present'
        ? 'GeoIP databases are already there (task geoip:sync -- --force to refresh)'
        : `GeoIP databases of ${result.month} are ready`,
    );
    return 0;
  } catch (error) {
    const reason = [error.message, error.cause?.message].filter(Boolean).join(': ');
    if (!argv.includes('--optional')) {
      log(`GeoIP sync failed: ${reason}`);
      return 1;
    }
    log(`WARN: GeoIP sync failed: ${reason}. New IPs stay without a location until "task geoip:sync" works.`);
    return 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), {
    dir: process.env.GEOIP_DB_DIR ? path.resolve(process.env.GEOIP_DB_DIR) : undefined,
    month: process.env.GEOIP_DB_MONTH || undefined,
  });
}

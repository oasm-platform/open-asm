import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { API_KEY_TOKEN_PREFIX } from '../../../common/constants/app.constants';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Largest multiple of 62 that fits in a byte; bytes at or above it are redrawn so no character is likelier. */
const UNBIASED_LIMIT = 248;
const PUBLIC_ID_LENGTH = 12;
const SECRET_LENGTH = 43;
/** Characters of the secret's tail kept for display: 3 base62 characters are ~18 of its ~256 bits. */
const LAST_CHARS_LENGTH = 3;
const TOKEN_PATTERN = new RegExp(
  `^${API_KEY_TOKEN_PREFIX}([0-9A-Za-z]{${PUBLIC_ID_LENGTH}})_([0-9A-Za-z]{${SECRET_LENGTH}})$`,
);
const HASH_PATTERN = /^[0-9a-f]{64}$/;

function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes((length - out.length) * 2)) {
      if (byte >= UNBIASED_LIMIT) continue;
      out += BASE62[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

/**
 * The credential a client holds: `oasm_<12 base62 publicId>_<43 base62 secret>`.
 * The public id finds the key row; the secret (~256 bit) is never stored, only
 * the SHA-256 of the whole token. Its string and JSON forms are redacted so a
 * stray log line cannot leak it; read `value` on purpose.
 */
export class ApiKeyToken {
  private constructor(
    readonly publicId: string,
    private readonly secret: string,
  ) {}

  static generate(): ApiKeyToken {
    return new ApiKeyToken(
      randomBase62(PUBLIC_ID_LENGTH),
      randomBase62(SECRET_LENGTH),
    );
  }

  /** Strict parse of client input; null on anything that is not exactly a token. */
  static parse(raw: unknown): ApiKeyToken | null {
    if (typeof raw !== 'string') return null;
    const match = TOKEN_PATTERN.exec(raw);
    return match ? new ApiKeyToken(match[1], match[2]) : null;
  }

  /** The full plaintext token. */
  get value(): string {
    return `${API_KEY_TOKEN_PREFIX}${this.publicId}_${this.secret}`;
  }

  /** The last 3 characters of the secret, to recognise a key in a list; never the whole secret. */
  get lastChars(): string {
    return this.secret.slice(-LAST_CHARS_LENGTH);
  }

  /** SHA-256 hex of the whole token (the public id is part of what is hashed). */
  hash(): string {
    return createHash('sha256').update(this.value).digest('hex');
  }

  /** Constant-time compare with a stored hash; false for any malformed or differently sized input. */
  matches(storedHash: string): boolean {
    if (!HASH_PATTERN.test(storedHash)) return false;
    const stored = Buffer.from(storedHash, 'hex');
    const own = Buffer.from(this.hash(), 'hex');
    if (stored.length !== own.length) return false;
    return timingSafeEqual(stored, own);
  }

  toString(): string {
    return `ApiKeyToken(${this.publicId})`;
  }

  toJSON(): string {
    return this.toString();
  }
}

import { readControlPlaneConfig } from './control-plane.config';

const SECRET = 'a'.repeat(32);
const URL_HTTPS = 'https://cp.example.com/api';

const read = (url?: string, secret?: string) =>
  readControlPlaneConfig({
    CONTROL_PLANE_API_URL: url,
    CONTROL_PLANE_SECRET: secret,
  });

const messageOf = (url?: string, secret?: string): string => {
  try {
    read(url, secret);
  } catch (error) {
    return error instanceof Error ? error.message : '';
  }
  throw new Error('expected the configuration to be refused');
};

describe('readControlPlaneConfig', () => {
  it.each([
    [undefined, undefined],
    ['', ''],
    ['  ', undefined],
  ])('is not configured when both are empty (%p, %p)', (url, secret) => {
    expect(read(url, secret)).toBeNull();
  });

  it('returns the URL without a trailing slash and the secret', () => {
    expect(read(`${URL_HTTPS}/`, SECRET)).toEqual({ apiUrl: URL_HTTPS, secret: SECRET });
  });

  it('names the variable that is missing', () => {
    expect(messageOf(URL_HTTPS, '')).toMatch(/^CONTROL_PLANE_SECRET /);
    expect(messageOf('', SECRET)).toMatch(/^CONTROL_PLANE_API_URL /);
  });

  it.each(['cp.example.com', 'ftp://cp.example.com', 'not a url'])(
    'refuses a URL that is not http(s): %p',
    (url) => {
      expect(messageOf(url, SECRET)).toMatch(/^CONTROL_PLANE_API_URL /);
    },
  );

  it.each(['http://cp.example.com/api', 'http://localhost.example.com', 'http://10.0.0.5'])(
    'refuses plain http outside localhost: %p',
    (url) => {
      expect(messageOf(url, SECRET)).toMatch(/^CONTROL_PLANE_API_URL .*https/);
    },
  );

  it.each(['http://localhost:4000/api', 'http://127.0.0.1:4000', 'http://[::1]:4000'])(
    'allows plain http on localhost: %p',
    (url) => {
      expect(read(url, SECRET)).toEqual({ apiUrl: url, secret: SECRET });
    },
  );

  it.each([
    'https://user:pass@cp.example.com/api',
    'https://cp.example.com/api?tenant=1',
    'https://cp.example.com/api#top',
    'https://cp.example.com/api?',
    'https://cp.example.com/api/#',
  ])('refuses a URL with credentials, a query or a fragment: %p', (url) => {
    expect(messageOf(url, SECRET)).toMatch(/^CONTROL_PLANE_API_URL /);
  });

  it('refuses a secret shorter than 32 characters', () => {
    expect(messageOf(URL_HTTPS, 'a'.repeat(31))).toMatch(/^CONTROL_PLANE_SECRET .*32/);
  });

  it('never puts a value into the error message', () => {
    const short = 'topsecretvalue';
    const long = 'topsecretvalue'.repeat(3);

    expect(messageOf(URL_HTTPS, short)).not.toContain(short);
    expect(messageOf('http://cp.example.com', long)).not.toContain(long);
    expect(messageOf('', long)).not.toContain(long);
    expect(messageOf('https://user:hunter2@cp.example.com', long)).not.toContain('hunter2');
  });
});

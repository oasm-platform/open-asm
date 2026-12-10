import {
  Aes256Gcm,
  CipherSuite,
  DhkemP256HkdfSha256,
  HkdfSha256,
} from '@hpke/core';
import {
  JOB_SECRETS_INFO,
  isValidEncryptionPublicKey,
  sealJobSecrets,
} from './job-secret-sealer';

const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});

const workerKeyPair = async () => {
  const keyPair = await suite.kem.generateKeyPair();
  const publicKey = Buffer.from(
    await suite.kem.serializePublicKey(keyPair.publicKey),
  );
  return { keyPair, publicKey };
};

const open = async (
  privateKey: CryptoKey,
  sealed: { enc: Buffer; ciphertext: Buffer },
  aad: string,
) => {
  const recipient = await suite.createRecipientContext({
    recipientKey: privateKey,
    enc: sealed.enc,
    info: new TextEncoder().encode(JOB_SECRETS_INFO),
  });
  const plain = await recipient.open(
    sealed.ciphertext,
    new TextEncoder().encode(aad),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as unknown;
};

describe('sealJobSecrets', () => {
  const payload = { config: { apiKey: 'k' }, inputs: { token: 't' } };

  it('seals the payload so only the worker key opens it, bound to the job and the worker', async () => {
    const { keyPair, publicKey } = await workerKeyPair();

    const sealed = await sealJobSecrets(publicKey, payload, 'job-1', 'worker-1');

    expect(sealed.alg).toBe('DHKEM-P256-HKDF-SHA256/HKDF-SHA256/AES-256-GCM');
    expect(sealed.ciphertext.toString()).not.toContain('apiKey');
    expect(await open(keyPair.privateKey, sealed, 'job-1|worker-1')).toEqual(payload);
    // The AAD binds it: it opens for no other job.
    await expect(open(keyPair.privateKey, sealed, 'job-2|worker-1')).rejects.toThrow();
  });

  it('fails for a key that is not a P-256 public key', async () => {
    await expect(
      sealJobSecrets(Buffer.from('not-a-key'), payload, 'job-1', 'worker-1'),
    ).rejects.toThrow();
  });
});

describe('isValidEncryptionPublicKey', () => {
  it('accepts an uncompressed P-256 point and rejects anything else', async () => {
    const { publicKey } = await workerKeyPair();

    expect(await isValidEncryptionPublicKey(publicKey)).toBe(true);
    expect(await isValidEncryptionPublicKey(Buffer.alloc(65))).toBe(false);
    expect(await isValidEncryptionPublicKey(Buffer.from('short'))).toBe(false);
  });
});

describe('Go interop fixture (upstream proxies)', () => {
  // Sealed once with this sealer; worker/internal/security/sealing_test.go
  // (TestOpenJobSecretsUpstreamFixture) opens the same hex with
  // fixturePrivateKey. Regenerating changes both.
  const fixturePrivateKey =
    '7585c485a1a72bc3b66395caaa37a1940848a5acba85dfff49a0a2b446792360';
  const fixtureUpstreamEnc =
    '041f0063e6e54715672783e52c5cd92ed83f1bb6b2c63431e73c4a75d29c76ec28bdc3d3249c4ff9a1b5d959e6e08d5d95f90f9f94946637dfa6c1b61d7afdd603';
  const fixtureUpstreamCiphertext =
    'b15354ab80ffc11ce18faf50455450dc2caa481ef111645b6a3b35dead5f1e60c246e50d5dafa00f00d4e6bef4b1260c522912addf8387f9720862bc4c0e588615dede3a7b50130398348fe14190f85bf16b9c4671ae1aa6db9a123a2989568bcb5b9c076d32f63a23f4d0d7b3e4e99510adc86701e53b7cc880a13826bc3a3a8753b1cb8c005503eae900294c52a5ad71176475d5c5caac691f14c10b480a268aa0e7cdb8672ae8722d2a48342330f9ed4af86526be0e5dada5';

  it('opens with the fixture key for job-2|worker-1 to the upstream payload', async () => {
    const privateKey = await suite.kem.deserializePrivateKey(
      Buffer.from(fixturePrivateKey, 'hex'),
    );
    const sealed = {
      enc: Buffer.from(fixtureUpstreamEnc, 'hex'),
      ciphertext: Buffer.from(fixtureUpstreamCiphertext, 'hex'),
    };

    expect(await open(privateKey, sealed, 'job-2|worker-1')).toEqual({
      config: {},
      inputs: {},
      upstream: {
        proxies: [
          {
            id: 'p1',
            name: 'one',
            protocol: 'socks5',
            host: '198.51.100.7',
            port: 1080,
            username: 'u',
            password: 'fixture-pass',
          },
        ],
      },
    });
    await expect(open(privateKey, sealed, 'job-1|worker-1')).rejects.toThrow();
  });
});

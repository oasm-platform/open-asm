import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { serveTechnologyIcons } from './serve-technology-icons';

describe('serveTechnologyIcons', () => {
  let root: string;
  let app: NestNodeApplication;
  let baseUrl: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'icons-'));
    const icons = path.join(root, 'icons');
    fs.mkdirSync(icons);
    fs.writeFileSync(path.join(icons, 'A (b) #+.svg'), '<svg/>');
    fs.writeFileSync(path.join(icons, 'B.png'), 'png');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');

    const module = await Test.createTestingModule({}).compile();
    app = module.createNestApplication<NestNodeApplication>(
      new NodeAdapter(),
    );
    serveTechnologyIcons(app, icons);
    await app.listen(0, '127.0.0.1');
    baseUrl = `${await app.getUrl()}/api/static/technologies`;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['A%20(b)%20%23%2B.svg?v=abc', 'image/svg+xml', '<svg/>'],
    ['B.png', 'image/png', 'png'],
  ])(
    'serves %s as a cached, script-free image',
    async (name, type, content) => {
      const response = await fetch(`${baseUrl}/${name}`);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(content);
      expect(response.headers.get('content-type')).toContain(type);
      expect(response.headers.get('cache-control')).toContain('max-age=');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain(
        'sandbox',
      );
    },
  );

  it.each(['missing.svg', '..%2Fsecret.txt', '%2e%2e/secret.txt'])(
    'does not serve %s',
    async (name) => {
      const response = await fetch(`${baseUrl}/${name}`);

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.text()).not.toBe('secret');
    },
  );
});

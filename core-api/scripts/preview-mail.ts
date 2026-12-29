import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildPasswordResetEmail,
  buildVerificationEmail,
} from '../src/modules/admin/system-configs/mail.template';

const outDir = join(__dirname, '..', '.tmp', 'mail-preview');
mkdirSync(outDir, { recursive: true });

const base = {
  to: 'ada@example.com',
  userName: 'Ada Lovelace',
  brandName: 'OASM',
};

const samples = {
  verification: buildVerificationEmail({
    ...base,
    url: 'https://app.example.com/api/auth/verify-email?token=demo-token&callbackURL=%2Flogin%3Fverified%3D1',
  }),
  'password-reset': buildPasswordResetEmail({
    ...base,
    url: 'https://app.example.com/api/auth/reset-password/demo-token?callbackURL=http%3A%2F%2Fapp.example.com%2Freset-password',
  }),
};

for (const [name, mail] of Object.entries(samples)) {
  const htmlPath = join(outDir, `${name}.html`);
  writeFileSync(htmlPath, mail.html ?? '', 'utf8');
  writeFileSync(join(outDir, `${name}.txt`), mail.text, 'utf8');
  console.log(`${name}: ${mail.subject} -> ${htmlPath}`);
}

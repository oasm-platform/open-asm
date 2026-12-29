import type { MailMessage } from './mail.service';

/**
 * Branded HTML mail matching the console's light theme (styles/theme.css).
 * Hex below are the OKLCH tokens converted for email clients, which do not
 * support oklch().
 */
const THEME = {
  background: '#fafcfe',
  surface: '#ffffff',
  foreground: '#0c121c',
  body: '#475569',
  muted: '#f1f5f8',
  mutedForeground: '#64748b',
  border: '#e2e8ef',
  primary: '#3471ff',
  primaryForeground: '#fafcfe',
} as const;

const FONT =
  "'Geist', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] ?? char,
  );

interface EmailContent {
  to: string;
  brandName: string;
  subject: string;
  previewText: string;
  heading: string;
  greeting: string;
  paragraphs: string[];
  action: { label: string; url: string };
  note: string;
}

const renderSubject = (content: EmailContent) => content.subject;

const renderText = (content: EmailContent): string =>
  [
    content.greeting,
    '',
    ...content.paragraphs,
    '',
    `${content.action.label}: ${content.action.url}`,
    '',
    content.note,
    '',
    `Sent by ${content.brandName}. This is an automated message, please do not reply.`,
  ].join('\n');

const renderHtml = (content: EmailContent): string => {
  const brand = escapeHtml(content.brandName);
  const initial = escapeHtml(
    (content.brandName.trim().charAt(0) || 'O').toUpperCase(),
  );
  const url = escapeHtml(content.action.url);
  const paragraphs = content.paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:${THEME.body};">${escapeHtml(paragraph)}</p>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <meta name="supported-color-schemes" content="light" />
    <title>${escapeHtml(content.subject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:${THEME.background};font-family:${FONT};color:${THEME.foreground};-webkit-font-smoothing:antialiased;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(content.previewText)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:${THEME.background};">
      <tr>
        <td align="center" style="padding:32px 16px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background-color:${THEME.surface};border:1px solid ${THEME.border};border-radius:12px;border-collapse:separate;">
            <tr>
              <td style="padding:28px 32px 0;">
                <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td width="32" height="32" align="center" valign="middle" bgcolor="${THEME.primary}" style="width:32px;height:32px;border-radius:8px;background-color:${THEME.primary};color:${THEME.primaryForeground};font-family:${FONT};font-size:15px;font-weight:700;line-height:32px;text-align:center;">${initial}</td>
                    <td style="padding-left:10px;font-family:${FONT};font-size:15px;font-weight:600;letter-spacing:-0.01em;color:${THEME.foreground};">${brand}</td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 32px 32px;">
                <h1 style="margin:0 0 12px;font-family:${FONT};font-size:22px;line-height:1.35;font-weight:600;letter-spacing:-0.02em;color:${THEME.foreground};">${escapeHtml(content.heading)}</h1>
                <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:${THEME.body};">${escapeHtml(content.greeting)}</p>
                ${paragraphs}
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0 0;">
                  <tr>
                    <td align="center" bgcolor="${THEME.primary}" style="border-radius:8px;background-color:${THEME.primary};">
                      <a href="${url}" target="_blank" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:14px;font-weight:600;line-height:1;color:${THEME.primaryForeground};text-decoration:none;border-radius:8px;">${escapeHtml(content.action.label)}</a>
                    </td>
                  </tr>
                </table>
                <p style="margin:20px 0 0;font-size:13px;line-height:1.6;color:${THEME.mutedForeground};">Or copy and paste this link into your browser:<br /><a href="${url}" target="_blank" style="color:${THEME.primary};word-break:break-all;">${url}</a></p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0 0;">
                  <tr>
                    <td style="padding:12px 14px;background-color:${THEME.muted};border-radius:8px;font-size:13px;line-height:1.55;color:${THEME.mutedForeground};">${escapeHtml(content.note)}</td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 32px;border-top:1px solid ${THEME.border};font-size:12px;line-height:1.5;color:${THEME.mutedForeground};">Sent by ${brand}. This is an automated message, please do not reply.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
};

const buildMessage = (content: EmailContent): MailMessage => ({
  to: content.to,
  subject: renderSubject(content),
  text: renderText(content),
  html: renderHtml(content),
});

const brandOrDefault = (brandName: string) => brandName.trim() || 'OASM';

const PLACEHOLDER_PATTERN = /{{\s*([A-Za-z0-9_.-]+)\s*}}/g;
const MAX_VARIABLE_VALUE_LENGTH = 10_000;
const stripNewlines = (value: string) => value.replace(/[\r\n]+/g, ' ');

/** Replace `{{name}}` placeholders; unknown names stay visible. */
export function interpolateTemplate(
  template: string,
  variables: Record<string, string>,
  options: { escape?: boolean } = {},
): string {
  return template.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, name)) return match;
    const raw = variables[name] ?? '';
    return options.escape ? escapeHtml(raw) : stripNewlines(raw);
  });
}

const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
};

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'tr',
  'blockquote',
]);

/** Single-pass tag scanner: tags never survive, script/style contents are dropped. */
const stripHtmlTags = (html: string): string => {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) break;
    const raw = html
      .slice(lt + 1, gt)
      .trim()
      .toLowerCase();
    const closing = raw.startsWith('/');
    const name = raw
      .replace(/^\/+/, '')
      .split(/\s+/)[0]
      .replace(/\/$/, '');
    if (!closing && (name === 'script' || name === 'style')) {
      const end = html.toLowerCase().indexOf(`</${name}`, gt + 1);
      if (end === -1) break;
      const endClose = html.indexOf('>', end + 1);
      if (endClose === -1) break;
      i = endClose + 1;
      continue;
    }
    if (name === 'br') out += '\n';
    else if (name === 'li' && !closing) out += '- ';
    else if (closing && BLOCK_TAGS.has(name)) out += '\n';
    i = gt + 1;
  }
  return out;
};

const htmlToText = (html: string): string =>
  stripHtmlTags(html)
    .replace(
      /&(nbsp|amp|lt|gt|quot|#39|#x27);/gi,
      (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity,
    )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

export interface CustomEmailInput {
  to: string;
  subject: string;
  body: string;
  variables?: Record<string, string>;
}

/** Renders an admin-authored HTML template inside the branded mail shell. */
export function buildCustomEmail({
  to,
  subject,
  body,
  variables = {},
}: CustomEmailInput): MailMessage {
  const safeVariables: Record<string, string> = {};
  for (const [key, value] of Object.entries(variables ?? {})) {
    if (typeof value === 'string') {
      safeVariables[key] = value.slice(0, MAX_VARIABLE_VALUE_LENGTH);
    }
  }
  const renderedSubject =
    stripNewlines(
      interpolateTemplate(subject, safeVariables, { escape: false }),
    ).trim() || 'Notification';
  const renderedBody = interpolateTemplate(body, safeVariables, {
    escape: true,
  });
  const text = htmlToText(renderedBody) || renderedSubject;
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <meta name="supported-color-schemes" content="light" />
    <title>${escapeHtml(renderedSubject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:${THEME.background};font-family:${FONT};color:${THEME.foreground};">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:${THEME.background};">
      <tr>
        <td align="center" style="padding:32px 16px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background-color:${THEME.surface};border:1px solid ${THEME.border};border-radius:12px;border-collapse:separate;">
            <tr>
              <td style="padding:28px 32px;font-family:${FONT};font-size:14px;line-height:1.6;color:${THEME.body};">${renderedBody}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
  return { to, subject: renderedSubject, text, html };
}

export interface AuthEmailInput {
  to: string;
  userName: string;
  brandName: string;
  url: string;
}

export function buildVerificationEmail({
  to,
  userName,
  brandName,
  url,
}: AuthEmailInput): MailMessage {
  const brand = brandOrDefault(brandName);
  return buildMessage({
    to,
    brandName: brand,
    subject: `Verify your email for ${brand}`,
    previewText: `Confirm your email to finish signing up for ${brand}.`,
    heading: 'Verify your email',
    greeting: `Hi ${userName},`,
    paragraphs: [`Confirm your email address to finish signing up for ${brand}.`],
    action: { label: 'Verify email', url },
    note: "The link expires in 24 hours. Once you confirm, an administrator approves your account before you can sign in. If you didn't sign up, you can ignore this email.",
  });
}

export function buildPasswordResetEmail({
  to,
  userName,
  brandName,
  url,
}: AuthEmailInput): MailMessage {
  const brand = brandOrDefault(brandName);
  return buildMessage({
    to,
    brandName: brand,
    subject: `Reset your password for ${brand}`,
    previewText: `Reset the password for your ${brand} account.`,
    heading: 'Reset your password',
    greeting: `Hi ${userName},`,
    paragraphs: [
      `We received a request to reset the password for your ${brand} account.`,
    ],
    action: { label: 'Reset password', url },
    note: "The link expires in 1 hour. If you didn't request a password reset, you can ignore this email.",
  });
}

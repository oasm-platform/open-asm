/**
 * Fixed placeholders each auth email event supplies. Admins pick from these
 * when editing a template; the service refuses unknown `{{name}}` placeholders.
 */
export enum EmailTemplateEvent {
  VERIFICATION = 'verification',
  PASSWORD_RESET = 'password_reset',
}

export const EMAIL_TEMPLATE_EVENT_KEYS = [
  EmailTemplateEvent.VERIFICATION,
  EmailTemplateEvent.PASSWORD_RESET,
];

export interface EmailTemplateVariableDefinition {
  name: string;
  sample: string;
}

export interface EmailTemplateEventDefinition {
  event: EmailTemplateEvent;
  variables: EmailTemplateVariableDefinition[];
  defaultSubject: string;
  defaultBody: string;
}

const paragraph =
  'margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;';
const muted =
  'margin:20px 0 0;font-size:13px;line-height:1.6;color:#64748b;';
const heading =
  'margin:0 0 12px;font-size:22px;line-height:1.35;font-weight:600;color:#0c121c;';
const button =
  'display:inline-block;padding:12px 24px;border-radius:8px;background-color:#3471ff;color:#fafcfe;font-size:14px;font-weight:600;text-decoration:none;';

export const EMAIL_TEMPLATE_EVENTS: Record<
  EmailTemplateEvent,
  EmailTemplateEventDefinition
> = {
  [EmailTemplateEvent.VERIFICATION]: {
    event: EmailTemplateEvent.VERIFICATION,
    variables: [
      { name: 'brandName', sample: 'OASM' },
      { name: 'userName', sample: 'Ada Lovelace' },
      { name: 'userEmail', sample: 'ada@example.com' },
      {
        name: 'verificationUrl',
        sample: 'https://app.example.com/verify-email?token=sample-token',
      },
      { name: 'expiresIn', sample: '24 hours' },
    ],
    defaultSubject: 'Verify your email for {{brandName}}',
    defaultBody: `<h1 style="${heading}">Verify your email</h1>
<p style="${paragraph}">Hi {{userName}},</p>
<p style="${paragraph}">Confirm your email address to finish signing up for {{brandName}}.</p>
<p style="margin:24px 0 0;"><a href="{{verificationUrl}}" style="${button}">Verify email</a></p>
<p style="${muted}">The link expires in {{expiresIn}}. Once you confirm, an administrator approves your account before you can sign in. If you didn&#39;t sign up, you can ignore this email.</p>`,
  },
  [EmailTemplateEvent.PASSWORD_RESET]: {
    event: EmailTemplateEvent.PASSWORD_RESET,
    variables: [
      { name: 'brandName', sample: 'OASM' },
      { name: 'userName', sample: 'Ada Lovelace' },
      { name: 'userEmail', sample: 'ada@example.com' },
      {
        name: 'resetUrl',
        sample: 'https://app.example.com/reset-password?token=sample-token',
      },
      { name: 'expiresIn', sample: '1 hour' },
    ],
    defaultSubject: 'Reset your password for {{brandName}}',
    defaultBody: `<h1 style="${heading}">Reset your password</h1>
<p style="${paragraph}">Hi {{userName}},</p>
<p style="${paragraph}">We received a request to reset the password for your {{brandName}} account.</p>
<p style="margin:24px 0 0;"><a href="{{resetUrl}}" style="${button}">Reset password</a></p>
<p style="${muted}">The link expires in {{expiresIn}}. If you didn&#39;t request a password reset, you can ignore this email.</p>`,
  },
};

const PLACEHOLDER_SOURCE = /{{\s*([A-Za-z0-9_.-]+)\s*}}/g;

export interface AuthEmailTemplateData {
  brandName: string;
  userName: string;
  userEmail: string;
  url: string;
}

/** Real values for an auth event; names match that event's variable catalog. */
export function buildAuthEmailVariables(
  event: EmailTemplateEvent,
  data: AuthEmailTemplateData,
): Record<string, string> {
  const brandName = data.brandName.trim() || 'OASM';
  if (event === EmailTemplateEvent.VERIFICATION) {
    return {
      brandName,
      userName: data.userName,
      userEmail: data.userEmail,
      verificationUrl: data.url,
      expiresIn: '24 hours',
    };
  }
  return {
    brandName,
    userName: data.userName,
    userEmail: data.userEmail,
    resetUrl: data.url,
    expiresIn: '1 hour',
  };
}

export function sampleEmailTemplateVariables(
  event: EmailTemplateEvent,
): Record<string, string> {
  return Object.fromEntries(
    EMAIL_TEMPLATE_EVENTS[event].variables.map(({ name, sample }) => [
      name,
      sample,
    ]),
  );
}

export function findUnknownEmailTemplateVariables(
  event: EmailTemplateEvent,
  ...templates: string[]
): string[] {
  const allowed = new Set(
    EMAIL_TEMPLATE_EVENTS[event].variables.map(({ name }) => name),
  );
  const unknown = new Set<string>();
  for (const template of templates) {
    for (const match of template.matchAll(PLACEHOLDER_SOURCE)) {
      if (!allowed.has(match[1])) unknown.add(match[1]);
    }
  }
  return [...unknown];
}

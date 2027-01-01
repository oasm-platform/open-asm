# mail module

Shared transactional React Email layer for authentication messages.

## Layout

- `mail.module.ts`: registers and exports `TransactionalMailService` and boots `AuthMailer`; imports `SystemConfigsModule` for `MailService`.
- `templates/template.types.ts`: `EmailTemplate<P>` (`id`, `subject`, `Component`) and translation helper types.
- `templates/shared/`: `EmailLayout`, `EmailButton`, `EmailContent` and `EmailFallbackLink` with inline styles.
- `templates/verify-email.tsx` (`verification`) and `templates/reset-password.tsx` (`password_reset`): React Email templates. The `id` selects the `mail.<id>.*` i18n prefix.
- `templates/render.tsx`: `renderEmail()` renders HTML and plain text.
- `transactional-mail.service.ts`: `render()` localizes with the recipient language (falling back to `en` for unset or unsupported languages), renders and returns `{ subject, html, text }` without sending; `send()` calls `render()` then hands the message to `MailService.send`.
- `auth-mailer.ts`: `AuthMailer` wires better-auth's `sendVerificationEmail` and `sendResetPassword` at boot.

## Public surface

- `TransactionalMailService.render(template, { to, lang, props })` → `{ subject, html, text }`.
- `TransactionalMailService.send(template, { to, lang, props })` sends through `MailService`.

## Invariants

- Every message uses the shared layout, includes a plain-text part, and derives its copy from `mail.<template.id>.<key>` translations. The resolved language is passed to `<Html>` and `<Body>` as `lang`.
- Outside local env (`isLocalEnv()` false), `AuthMailer` refuses to send verification or reset mail while `BASE_URL` is unset and logs an operator error: better-auth would otherwise build the link from the request's `Host`.
- Verification mail is skipped for server-side sign-ups (no request) and SSO callbacks; it is awaited during sign-up (as before) and SMTP failures are logged and never fail sign-up.
- Password-reset mail is HTTP-request-only, credential-account-only and never sent to `Role.BOT`; the callback starts delivery without awaiting SMTP. The auth middleware returns a generic success before token creation for ineligible accounts.
- Mail modules never read `settings.emailTemplates`; auth mail always uses code templates.

## Coupling

- Imports `SystemConfigsModule` for `MailService` and `SystemConfigsService` (brand name).
- `AuthMailer` injects the global `AUTH_INSTANCE_KEY`; `MailModule` is registered in `combine.module.ts`.

## Testing

- `transactional-mail.service.spec.ts` covers localization/fallback, render and send.
- `templates/render.spec.ts` renders one template with the real `react-email` renderer (not mocked); Jest needs `.cjs` transformed and `react-email`/`@react-email` in `transformIgnorePatterns` for this.
- `auth-mailer.spec.ts` covers verification/reset eligibility, non-blocking reset delivery and swallowed failures.

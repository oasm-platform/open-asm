const PLACEHOLDER_SOURCE = /{{\s*([A-Za-z0-9_.-]+)\s*}}/g;

export function escapeHtmlValue(value: string): string {
  return value.replace(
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
}

/** Unique `{{variable}}` names used in the given subject/body strings. */
export function extractTemplateVariables(...sources: string[]): string[] {
  const names = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(PLACEHOLDER_SOURCE)) {
      names.add(match[1]);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Replace placeholders; unknown names stay visible. */
export function fillTemplateVariables(
  template: string,
  variables: Record<string, string>,
  options: { escape?: boolean } = {},
): string {
  const replaced = template.replace(PLACEHOLDER_SOURCE, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, name)) return match;
    const value = variables[name] ?? '';
    return options.escape ? escapeHtmlValue(value) : value;
  });
  return options.escape ? replaced : replaced.replace(/[\r\n]+/g, ' ');
}

/** Self-contained preview document rendered in a sandboxed iframe. */
export function buildEmailPreviewHtml(
  subject: string,
  body: string,
  variables: Record<string, string>,
): string {
  const renderedSubject = fillTemplateVariables(subject, variables);
  const renderedBody = fillTemplateVariables(body, variables, { escape: true });
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#fafcfe;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#475569}.wrap{padding:20px}.card{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8ef;border-radius:12px;padding:24px}.subject{font-size:16px;font-weight:600;color:#0c121c;margin-bottom:12px}</style></head><body><div class="wrap"><div class="card"><div class="subject">${escapeHtmlValue(renderedSubject)}</div><div>${renderedBody}</div></div></div></body></html>`;
}

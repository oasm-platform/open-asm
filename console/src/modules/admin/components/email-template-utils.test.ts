import { describe, expect, it } from 'vitest';
import {
  buildEmailPreviewHtml,
  escapeHtmlValue,
  extractTemplateVariables,
  fillTemplateVariables,
  sanitizeEmailHtml,
} from './email-template-utils';

describe('email template utils', () => {
  it('extracts unique variable names from subject and body', () => {
    expect(
      extractTemplateVariables(
        'Hello {{name}} and {{ name }}',
        '<p>{{product}} for {{name}}</p>',
      ),
    ).toEqual(['name', 'product']);
  });

  it('fills variables, escaping values in html and stripping newlines otherwise', () => {
    expect(
      fillTemplateVariables('Hi {{name}}\nline', { name: '<Ada>\nLovelace' }),
    ).toBe('Hi <Ada> Lovelace line');
    expect(
      fillTemplateVariables('<p>{{name}}{{missing}}</p>', { name: '<b>' }, {
        escape: true,
      }),
    ).toBe('<p>&lt;b&gt;{{missing}}</p>');
  });

  it('escapes inserted values in the preview body and subject', () => {
    const html = buildEmailPreviewHtml(
      'Hi {{name}}',
      '<p>{{name}}</p>',
      { name: '<img src=x>' },
    );

    expect(html).toContain('Hi &lt;img src=x&gt;');
    expect(html).toContain('<p>&lt;img src=x&gt;</p>');
  });

  it('escapes html characters', () => {
    expect(escapeHtmlValue(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('strips scripts, event handlers and dangerous urls from editor html', () => {
    const cleaned = sanitizeEmailHtml(
      '<p onclick="x()" style="color:#475569">Hi <a href="javascript:alert(1)">x</a></p><script>alert(2)</script><img src="https://cdn/x.png" onerror="y()">',
    );

    expect(cleaned).not.toContain('script');
    expect(cleaned).not.toContain('onclick');
    expect(cleaned).not.toContain('onerror');
    expect(cleaned).not.toContain('javascript:');
    expect(cleaned).toContain('style="color:#475569"');
    expect(cleaned).toContain('src="https://cdn/x.png"');
  });
});

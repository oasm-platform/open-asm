import { createElement } from 'react';
import { render } from 'react-email';
import type { EmailTemplate, EmailTemplateProps } from './template.types';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export async function renderEmail<P extends object>(
  template: EmailTemplate<P>,
  props: P & EmailTemplateProps,
): Promise<RenderedEmail> {
  const element = createElement(template.Component, props);
  const [html, text] = await Promise.all([
    render(element),
    render(element, { plainText: true }),
  ]);
  return { subject: template.subject(props), html, text };
}

import type { ReactElement } from 'react';

export type Translate = (key: string, args?: Record<string, string>) => string;

export interface EmailTemplateProps {
  t: Translate;
  lang: string;
}

export interface EmailTemplate<P extends object> {
  id: string;
  subject: (props: P & EmailTemplateProps) => string;
  Component: (props: P & EmailTemplateProps) => ReactElement;
}

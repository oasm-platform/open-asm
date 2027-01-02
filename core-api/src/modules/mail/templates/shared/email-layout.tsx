import {
  Body,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Section,
  Text,
} from 'react-email';
import type { ReactElement, ReactNode } from 'react';

export function EmailLayout({
  brandName,
  preview,
  heading,
  children,
  footer,
  lang,
}: {
  brandName: string;
  preview: string;
  heading: string;
  children: ReactNode;
  footer: string;
  lang: string;
}): ReactElement {
  return (
    <Html lang={lang}>
      <Head />
      <Preview>{preview}</Preview>
      <Body lang={lang} style={{ backgroundColor: '#fafcfe', margin: 0, padding: '32px 16px' }}>
        <Container
          style={{
            backgroundColor: '#ffffff',
            border: '1px solid #e2e8ef',
            borderRadius: '12px',
            margin: '0 auto',
            maxWidth: '560px',
            padding: '28px 32px',
          }}
        >
          <Text style={{ color: '#0c121c', fontSize: '15px', fontWeight: 600 }}>
            {brandName}
          </Text>
          <Heading style={{ color: '#0c121c', fontSize: '22px', fontWeight: 600 }}>
            {heading}
          </Heading>
          {children}
          <Section style={{ borderTop: '1px solid #e2e8ef', marginTop: '24px', paddingTop: '16px' }}>
            <Text style={{ color: '#64748b', fontSize: '12px' }}>{footer}</Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

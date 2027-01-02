import { Button } from 'react-email';
import type { ReactElement } from 'react';

export function EmailButton({
  href,
  children,
}: {
  href: string;
  children: string;
}): ReactElement {
  return (
    <Button
      href={href}
      style={{
        backgroundColor: '#3471ff',
        borderRadius: '8px',
        color: '#ffffff',
        display: 'inline-block',
        fontSize: '14px',
        fontWeight: 600,
        padding: '12px 24px',
        textDecoration: 'none',
      }}
    >
      {children}
    </Button>
  );
}

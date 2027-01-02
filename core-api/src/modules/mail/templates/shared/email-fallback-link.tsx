import { Link, Text } from 'react-email';
import type { ReactElement } from 'react';

export function EmailFallbackLink({
  label,
  url,
}: {
  label: string;
  url: string;
}): ReactElement {
  return (
    <Text style={{ color: '#64748b', fontSize: '13px', lineHeight: '1.6' }}>
      {label}{' '}
      <Link href={url} style={{ color: '#3471ff', wordBreak: 'break-all' }}>
        {url}
      </Link>
    </Text>
  );
}

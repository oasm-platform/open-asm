import { Text } from 'react-email';
import type { ReactElement } from 'react';

export function EmailContent({
  greeting,
  message,
  note,
}: {
  greeting: string;
  message: string;
  note: string;
}): ReactElement {
  const body = { color: '#475569', fontSize: '14px', lineHeight: '1.6' };
  return (
    <>
      <Text style={body}>{greeting}</Text>
      <Text style={body}>{message}</Text>
      <Text
        style={{
          backgroundColor: '#f1f5f8',
          borderRadius: '8px',
          color: '#64748b',
          fontSize: '13px',
          lineHeight: '1.6',
          padding: '12px 14px',
        }}
      >
        {note}
      </Text>
    </>
  );
}

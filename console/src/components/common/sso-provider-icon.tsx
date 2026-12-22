import { cn } from '@/lib/utils';
import { resolveClientUrl } from '@/utils/storage-url';
import { ssoTypeIconUrl } from '@/utils/sso';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';

interface SsoProviderIconProps {
  /** The provider type, for the logo the platform ships */
  type: string;
  /** The logo an admin uploaded; shown first when set */
  logoUrl?: string | null;
  className?: string;
}

function IconWithFallback({ type, logoUrl, className }: SsoProviderIconProps) {
  const sources = [resolveClientUrl(logoUrl), ssoTypeIconUrl(type)].filter(
    (src): src is string => !!src,
  );
  const [failed, setFailed] = useState(0);
  const src = sources[failed];

  if (!src) {
    return <KeyRound aria-hidden className={cn('size-4 shrink-0', className)} />;
  }
  return (
    <img
      src={src}
      alt=""
      className={cn('size-4 shrink-0 object-contain', className)}
      onError={() => setFailed((count) => count + 1)}
    />
  );
}

/**
 * Logo of a single sign-on provider: its uploaded logo, else the one of its
 * type, else a key icon when neither loads.
 */
export function SsoProviderIcon(props: SsoProviderIconProps) {
  // A new logo starts over from the first source
  return <IconWithFallback key={`${props.type}|${props.logoUrl ?? ''}`} {...props} />;
}

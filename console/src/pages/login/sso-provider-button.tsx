import { SsoProviderIcon } from '@/components/common/sso-provider-icon';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import type { PublicSsoProviderDto } from '@/services/apis/gen/queries';
import { Loader2Icon } from 'lucide-react';

interface SsoProviderButtonProps {
  provider: PublicSsoProviderDto;
  pending: boolean;
  disabled: boolean;
  onSelect: (providerId: string) => void;
}

/** "Continue with …" button of one single sign-on provider */
export function SsoProviderButton({
  provider,
  pending,
  disabled,
  onSelect,
}: SsoProviderButtonProps) {
  const t = useT();
  return (
    <Button
      type="button"
      variant="outline"
      className="w-full"
      disabled={disabled}
      onClick={() => onSelect(provider.providerId)}
    >
      {pending ? (
        <Loader2Icon className="animate-spin" />
      ) : (
        <SsoProviderIcon type={provider.type} logoUrl={provider.logoUrl} />
      )}
      {t('auth.sso.continueWith', { name: provider.name })}
    </Button>
  );
}

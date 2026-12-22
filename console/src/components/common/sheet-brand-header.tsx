import LogoFrame from '@/components/ui/logo-frame';
import {
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import type { ReactNode } from 'react';

interface SheetBrandHeaderProps {
  /** The mark itself (24px): `Image`, `SsoProviderIcon`... It is framed here */
  logo: ReactNode;
  title: ReactNode;
  description?: ReactNode;
}

/**
 * Header every sheet with a logo shares (connect, integration detail, tool
 * config, SSO provider): the framed 24px mark next to the title, the
 * description under them.
 */
export function SheetBrandHeader({
  logo,
  title,
  description,
}: SheetBrandHeaderProps) {
  return (
    <SheetHeader>
      <div className="flex items-center gap-2">
        <LogoFrame className="shrink-0">{logo}</LogoFrame>
        <SheetTitle>{title}</SheetTitle>
      </div>
      {description && <SheetDescription>{description}</SheetDescription>}
    </SheetHeader>
  );
}

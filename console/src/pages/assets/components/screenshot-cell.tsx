import type { GetAssetsResponseDto } from '@/services/apis/gen/queries';
import { useT } from '@/lib/i18n-dictionary';
import { X } from 'lucide-react';
import React, { useCallback, useEffect } from 'react';

interface ScreenshotCellProps {
  asset: GetAssetsResponseDto;
  /** `lg` is for detail pages, where the screenshot is a primary element. */
  size?: 'sm' | 'lg';
}

const THUMBNAIL_SIZE = {
  sm: { empty: 'w-50 h-30', image: 'w-50 h-[112.5px]' },
  lg: { empty: 'w-full aspect-video', image: 'w-full aspect-video' },
} as const;

const ScreenshotCell: React.FC<ScreenshotCellProps> = ({ asset, size = 'sm' }) => {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  // The path that failed to load: a different screenshot gets its own try
  const [failedPath, setFailedPath] = React.useState<string | null>(null);
  const path = (asset.screenshotPath as unknown as string | null) ?? null;

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  // An image that does not load reads as no screenshot at all
  if (!path || failedPath === path) {
    return (
      <div className={`${THUMBNAIL_SIZE[size].empty} border-dashed border-2 rounded-lg flex items-center justify-center`}>
        <span className="text-gray-500 text-sm">{t('assets.screenshot.none')}</span>
      </div>
    );
  }

  return (
    <>
      <div className={`${THUMBNAIL_SIZE[size].image} relative overflow-hidden rounded-lg`}>
        <img
          className="w-full h-full object-cover cursor-pointer transition-transform duration-200 hover:scale-105"
          src={path}
          alt={t('assets.screenshot.alt')}
          onClick={(e) => { e.stopPropagation(); setOpen(true); }}
          onError={() => setFailedPath(path)}
        />
      </div>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80"
          onClick={(e) => { e.stopPropagation(); close(); }}
        >
          <button
            className="absolute top-4 right-4 z-10 p-2 rounded-full bg-black/50 text-white hover:bg-black/70 transition-colors"
            onClick={(e) => { e.stopPropagation(); close(); }}
            aria-label={t('assets.screenshot.close')}
          >
            <X className="w-6 h-6" />
          </button>
          <img
            className="max-w-[90vw] max-h-[90vh] object-contain rounded-lg"
            src={path}
            alt={t('assets.screenshot.altFull')}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
};

export default ScreenshotCell;

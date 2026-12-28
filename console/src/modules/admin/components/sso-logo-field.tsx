import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import type { SchemaFieldWidgetProps } from '@/pages/integrations/components/schema-field';
import {
  useSsoProvidersControllerConfirmLogo,
  useSsoProvidersControllerPresignLogo,
} from '@/services/apis/gen/queries';
import { uploadToPresignedUrl } from '@/services/storage';
import { resolveClientUrl } from '@/utils/storage-url';
import { ImageIcon, Loader2, Trash2, Upload } from 'lucide-react';
import { createContext, useContext, useRef, useState } from 'react';
import { toast } from 'sonner';

const LOGO_MAX_SIZE_BYTES = 5 * 1024 * 1024;
// Mirrors the server allow-list of the provider logo upload (no SVG: it can
// carry script). The server signs the type of the file's extension, so the
// PUT must send that one.
const LOGO_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};
const LOGO_ACCEPT = [...new Set(Object.values(LOGO_TYPES))].join(',');

/** The logo the provider has saved, so the field can show it before any upload */
export const SsoSavedLogoContext = createContext<{
  path: string | null;
  url: string | null;
}>({ path: null, url: null });

/**
 * `ui:widget: logo`: uploads straight to storage (presign, PUT, confirm) and
 * puts the confirmed path in the field. The upload is only attached to the
 * provider when the form is saved.
 */
export function SsoLogoField({
  fieldKey,
  prop,
  value,
  onChange,
}: SchemaFieldWidgetProps) {
  const t = useT();
  const saved = useContext(SsoSavedLogoContext);
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploaded, setUploaded] = useState<{
    path: string;
    url: string;
  } | null>(null);
  const [uploading, setUploading] = useState(false);
  const presign = useSsoProvidersControllerPresignLogo();
  const confirm = useSsoProvidersControllerConfirmLogo();

  const path = typeof value === 'string' ? value : '';
  const previewUrl = resolveClientUrl(
    path && uploaded?.path === path
      ? uploaded.url
      : path && saved.path === path
        ? saved.url
        : null,
  );

  const pick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const contentType =
      LOGO_TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''];
    if (!contentType || (file.type && file.type !== contentType)) {
      toast.error(t('admin.sso.logo.unsupportedType'));
      return;
    }
    if (file.size > LOGO_MAX_SIZE_BYTES) {
      toast.error(t('admin.brandSettings.fileTooLarge'));
      return;
    }
    setUploading(true);
    try {
      // Order is load-bearing: presign -> PUT bytes -> confirm
      const { uploadUrl, key } = await presign.mutateAsync({
        data: { fileName: file.name },
      });
      // The signed Content-Type is the one of the extension: echo it verbatim
      await uploadToPresignedUrl(uploadUrl, file, contentType);
      const confirmed = await confirm.mutateAsync({ data: { key } });
      setUploaded({ path: confirmed.path, url: confirmed.url });
      onChange(confirmed.path);
    } catch {
      toast.error(t('admin.brandSettings.uploadFailed'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex items-center gap-4">
      <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-dashed bg-muted/40">
        {previewUrl ? (
          <img
            src={previewUrl}
            alt={t('admin.brandSettings.logoPreview')}
            className="size-full object-contain p-2"
          />
        ) : (
          <ImageIcon className="size-6 text-muted-foreground" />
        )}
      </div>
      <input
        ref={fileInput}
        id={fieldKey}
        name={fieldKey}
        type="file"
        aria-label={prop.title ?? fieldKey}
        accept={LOGO_ACCEPT}
        className="hidden"
        onChange={(event) => void pick(event)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={uploading}
          onClick={() => fileInput.current?.click()}
        >
          {uploading ? <Loader2 className="animate-spin" /> : <Upload />}
          {path
            ? t('admin.brandSettings.change')
            : t('admin.brandSettings.upload')}
        </Button>
        {path && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={uploading}
            onClick={() => onChange('')}
          >
            <Trash2 />
            {t('common.remove')}
          </Button>
        )}
      </div>
    </div>
  );
}

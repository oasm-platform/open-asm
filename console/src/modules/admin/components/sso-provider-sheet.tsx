import { SheetBrandHeader } from '@/components/common/sheet-brand-header';
import { SsoProviderIcon } from '@/components/common/sso-provider-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetFooter } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useT } from '@/lib/i18n-dictionary';
import { SchemaField } from '@/pages/integrations/components/schema-field';
import {
  getRootControllerGetMetadataQueryKey,
  getSsoProvidersControllerListQueryKey,
  useSsoProvidersControllerCreate,
  useSsoProvidersControllerGetSchemas,
  useSsoProvidersControllerUpdate,
  type SsoProviderResponseDto,
} from '@/services/apis/gen/queries';
import { apiErrorMessage } from '@/utils/sso';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Loader2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { SsoLogoField, SsoSavedLogoContext } from './sso-logo-field';
import {
  buildCreateRequest,
  buildUpdateRequest,
  initialValues,
  reseedValues,
  ssoErrorMessage,
  ssoFieldKeys,
  ssoTypeSchemas,
  validateSsoValues,
  valuesFromProvider,
  type SsoFormErrors,
  type SsoFormValues,
  type SsoTypeSchema,
} from './sso-form';
import { localizeSsoSchema, ssoTypeTitle } from './sso-schema-i18n';

/** The redirect URI to register at the provider */
export const ssoCallbackUrl = (
  providerId: string,
  provider?: SsoProviderResponseDto,
): string =>
  provider?.callbackUrl ??
  new URL(
    provider?.callbackPath ?? `/api/auth/oauth2/callback/${providerId}`,
    window.location.origin,
  ).toString();

/** Widgets the form owns; the others are built into the schema field */
const WIDGETS = { logo: SsoLogoField };

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <div className="flex gap-2">
        <div className="min-w-0 flex-1">
          <Input readOnly value={value} className="font-mono text-xs" />
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={label}
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </div>
    </div>
  );
}

interface FieldRowProps {
  fieldKey: string;
  schema: SsoTypeSchema;
  value: unknown;
  error?: string;
  editing: boolean;
  hasSecret: boolean;
  required: boolean;
  onChange: (key: string, value: unknown) => void;
}

/** Label, control, hint and error of one schema field */
function FieldRow({
  fieldKey,
  schema,
  value,
  error,
  editing,
  hasSecret,
  required,
  onChange,
}: FieldRowProps) {
  const t = useT();
  const prop = schema.properties[fieldKey];
  const isSwitch = prop.type === 'boolean';
  // The stored secret is never sent back: say that leaving it empty keeps it
  const shown =
    editing && hasSecret && prop['ui:widget'] === 'password'
      ? { ...prop, 'ui:placeholder': t('admin.sso.field.clientSecretSaved') }
      : prop;
  const control = (
    <SchemaField
      fieldKey={fieldKey}
      prop={shown}
      value={value}
      onChange={(next) => onChange(fieldKey, next)}
      disabled={editing && prop['ui:immutable'] === true}
      widgets={WIDGETS}
    />
  );
  const message = error && (
    <p role="alert" className="text-xs text-destructive">
      {error}
    </p>
  );

  if (isSwitch) {
    return (
      <div id={`sso-field-${fieldKey}`} className="space-y-1">
        <div className="flex items-center justify-between gap-4">
          <Label
            htmlFor={fieldKey}
            className="flex cursor-pointer flex-col items-start gap-1"
          >
            <span className="font-medium">{prop.title}</span>
            {prop.description && (
              <span className="text-xs font-normal text-muted-foreground">
                {prop.description}
              </span>
            )}
          </Label>
          {control}
        </div>
        {message}
      </div>
    );
  }
  return (
    <div id={`sso-field-${fieldKey}`} className="space-y-2">
      <Label htmlFor={prop.type === 'array' ? `${fieldKey}[0]` : fieldKey}>
        {prop.title}
        {required && <span className="ml-1 text-destructive">*</span>}
      </Label>
      {control}
      {prop.description && (
        <p className="text-xs text-muted-foreground">{prop.description}</p>
      )}
      {message}
    </div>
  );
}

interface SsoProviderFormProps {
  types: SsoTypeSchema[];
  provider?: SsoProviderResponseDto;
  onClose: () => void;
}

/** The form itself. Mounted per open, so it starts from the provider or the defaults */
function SsoProviderForm({ types, provider, onClose }: SsoProviderFormProps) {
  const t = useT();
  const editing = !!provider;
  const queryClient = useQueryClient();

  const [typeId, setTypeId] = useState(
    () => (types.find((s) => s.$id === provider?.type) ?? types[0]).$id,
  );
  const schema = types.find((s) => s.$id === typeId) ?? types[0];
  const [values, setValues] = useState<SsoFormValues>(() =>
    provider ? valuesFromProvider(schema, provider) : initialValues(schema),
  );
  const [errors, setErrors] = useState<SsoFormErrors>({});
  // Fields the admin changed: a new type's defaults leave them alone
  const touched = useRef(new Set<string>());

  const localized = useMemo(() => localizeSsoSchema(t, schema), [t, schema]);
  const fieldKeys = ssoFieldKeys(schema);

  const onSuccess = () => {
    toast.success(t('admin.sso.saved'));
    onClose();
    return Promise.all([
      queryClient.invalidateQueries({
        queryKey: getSsoProvidersControllerListQueryKey(),
      }),
      queryClient.invalidateQueries({
        queryKey: getRootControllerGetMetadataQueryKey(),
      }),
    ]);
  };
  const onError = (error: unknown) =>
    toast.error(apiErrorMessage(error, t('admin.sso.saveFailed')));
  const create = useSsoProvidersControllerCreate({
    mutation: { onSuccess, onError },
  });
  const update = useSsoProvidersControllerUpdate({
    mutation: { onSuccess, onError },
  });
  const isPending = create.isPending || update.isPending;

  const changeField = (key: string, value: unknown) => {
    touched.current.add(key);
    setValues((current) => ({ ...current, [key]: value }));
    setErrors(({ [key]: _cleared, ...rest }) => rest);
  };

  /** A new provider takes the new type's defaults; an edited one keeps its values */
  const changeType = (next: string) => {
    const nextSchema = types.find((s) => s.$id === next);
    if (!nextSchema) return;
    setTypeId(next);
    setValues((current) =>
      reseedValues(nextSchema, current, { editing, touched: touched.current }),
    );
    setErrors({});
  };

  const onSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const found = validateSsoValues(schema, values, { editing });
    setErrors(found);
    const first = fieldKeys.find((key) => key in found);
    if (first) {
      document
        .getElementById(`sso-field-${first}`)
        ?.scrollIntoView({ block: 'center' });
      return;
    }
    if (provider) {
      update.mutate({
        id: provider.id,
        data: buildUpdateRequest(schema, values, provider),
      });
    } else {
      create.mutate({ data: buildCreateRequest(schema, values) });
    }
  };

  // Consecutive switches share one box, the other fields stand on their own
  const groups: string[][] = [];
  for (const key of fieldKeys) {
    const isSwitch = schema.properties[key].type === 'boolean';
    const last = groups[groups.length - 1];
    if (isSwitch && last && schema.properties[last[0]].type === 'boolean')
      last.push(key);
    else groups.push([key]);
  }

  const row = (key: string) => (
    <FieldRow
      key={key}
      fieldKey={key}
      schema={localized}
      value={values[key]}
      error={errors[key] && ssoErrorMessage(t, key, errors[key])}
      editing={editing}
      hasSecret={!!provider?.hasClientSecret}
      // The stored secret stays when the field is left empty
      required={
        !!schema.required?.includes(key) && !(editing && key === 'clientSecret')
      }
      onChange={changeField}
    />
  );

  return (
    <SsoSavedLogoContext.Provider
      value={{
        path: provider?.logoPath ?? null,
        url: provider?.logoUrl ?? null,
      }}
    >
      <SheetBrandHeader
        logo={
          <SsoProviderIcon
            type={typeId}
            logoUrl={provider?.logoUrl}
            className="size-6"
          />
        }
        title={provider ? t('admin.sso.editTitle') : t('admin.sso.addTitle')}
        description={t('admin.sso.dialogDescription')}
      />
      {/* Form so Enter in any text field saves, like the connector sheets */}
      <form noValidate onSubmit={onSubmit} className="contents">
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="sso-type">{t('admin.sso.field.type')}</Label>
            <Select value={typeId} onValueChange={changeType}>
              <SelectTrigger id="sso-type" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {types.map((item) => (
                  <SelectItem key={item.$id} value={item.$id}>
                    <SsoProviderIcon type={item.$id} />
                    {ssoTypeTitle(t, item)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {localized.description && (
              <p className="text-sm text-muted-foreground">
                {localized.description}
              </p>
            )}
          </div>

          <CopyField
            label={t('admin.sso.field.redirectUri')}
            value={ssoCallbackUrl(String(values.providerId ?? ''), provider)}
          />

          {typeId === 'entra' && (
            <Alert>
              <AlertDescription className="space-y-1 text-sm">
                <p>{t('admin.sso.entraHelp.register')}</p>
                <p>{t('admin.sso.entraHelp.roles')}</p>
                <p>{t('admin.sso.entraHelp.assignment')}</p>
              </AlertDescription>
            </Alert>
          )}

          {groups.map((group) =>
            schema.properties[group[0]].type === 'boolean' ? (
              <div
                key={group.join()}
                className="space-y-4 rounded-lg border p-4"
              >
                {group.map(row)}
              </div>
            ) : (
              row(group[0])
            ),
          )}
        </div>
        <SheetFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={isPending}>
            {isPending && <Loader2 className="animate-spin" />}
            {t('common.save')}
          </Button>
        </SheetFooter>
      </form>
    </SsoSavedLogoContext.Provider>
  );
}

interface SsoProviderSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The provider to edit; a new one is created when left out */
  provider?: SsoProviderResponseDto;
}

/** Add or edit a single sign-on provider; the form comes from the API's JSON Schemas */
export function SsoProviderSheet({
  open,
  onOpenChange,
  provider,
}: SsoProviderSheetProps) {
  const t = useT();
  const { data, isLoading } = useSsoProvidersControllerGetSchemas();
  const types = useMemo(() => ssoTypeSchemas(data?.schema), [data]);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-lg">
        {types.length ? (
          <SsoProviderForm
            types={types}
            provider={provider}
            onClose={() => onOpenChange(false)}
          />
        ) : (
          <>
            <SheetBrandHeader
              logo={<KeyRound aria-hidden className="size-6" />}
              title={
                provider ? t('admin.sso.editTitle') : t('admin.sso.addTitle')
              }
              description={t('admin.sso.dialogDescription')}
            />
            <div className="flex-1 space-y-4 px-4 py-2">
              {isLoading ? (
                <>
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                </>
              ) : (
                <p className="text-sm text-destructive">
                  {t('admin.sso.schemasFailed')}
                </p>
              )}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

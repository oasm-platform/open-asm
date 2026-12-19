import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { type TFunction, useT } from '@/lib/i18n-dictionary';
import {
  getRootControllerGetMetadataQueryKey,
  getSsoProvidersControllerListQueryKey,
  SsoProviderType,
  useSsoProvidersControllerCreate,
  useSsoProvidersControllerUpdate,
  type SsoProviderResponseDto,
} from '@/services/apis/gen/queries';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Loader2, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { apiErrorMessage } from '@/utils/sso';

interface Preset {
  label: string;
  name: string;
  providerId: string;
  issuerPlaceholder?: string;
  roleClaim: string;
  /**
   * Starting values for a new provider. Only Entra has a known role setup
   * (the app roles the help text creates); the others start without role
   * sync or a role requirement, and without sign-up, so nothing is refused
   * or opened up by a claim the admin never configured.
   */
  roleSync: boolean;
  adminRoleValues: string;
  allowedRoleValues: string;
  allowSignUp: boolean;
}

const NO_ROLES = {
  roleSync: false,
  adminRoleValues: '',
  allowedRoleValues: '',
  allowSignUp: false,
} as const;

/** Defaults per provider type; every type is OpenID Connect underneath */
export const SSO_PRESETS: Record<SsoProviderType, Preset> = {
  entra: {
    label: 'Microsoft Entra ID',
    name: 'Microsoft',
    providerId: 'entra',
    roleClaim: 'roles',
    roleSync: true,
    adminRoleValues: 'OASM.Admin',
    allowedRoleValues: 'OASM.User',
    allowSignUp: true,
  },
  google: {
    label: 'Google Workspace',
    name: 'Google',
    providerId: 'google',
    issuerPlaceholder: 'https://accounts.google.com',
    // Google sends no roles; its Workspace domain (hd) is the gate, entered
    // as a required value. Sign-up needs one (the API refuses otherwise).
    roleClaim: 'hd',
    ...NO_ROLES,
  },
  okta: {
    label: 'Okta',
    name: 'Okta',
    providerId: 'okta',
    issuerPlaceholder: 'https://your-org.okta.com',
    roleClaim: 'groups',
    ...NO_ROLES,
  },
  keycloak: {
    label: 'Keycloak',
    name: 'Keycloak',
    providerId: 'keycloak',
    issuerPlaceholder: 'https://keycloak.example.com/realms/your-realm',
    roleClaim: 'realm_access.roles',
    ...NO_ROLES,
  },
  oidc: {
    label: 'OpenID Connect',
    name: 'Single sign-on',
    providerId: 'sso',
    issuerPlaceholder: 'https://idp.example.com',
    roleClaim: 'roles',
    ...NO_ROLES,
  },
};

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;

/** Space or comma separated list, trimmed and de-duplicated */
const splitList = (value: string) => [
  ...new Set(
    value
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean),
  ),
];

const createSchema = (t: TFunction, editing: boolean) =>
  z
    .object({
      type: z.nativeEnum(SsoProviderType),
      providerId: z.string().trim(),
      name: z.string().trim().min(1, t('admin.sso.error.required')).max(60),
      tenantId: z.string().trim().max(100),
      issuerUrl: z.string().trim().max(500),
      clientId: z.string().trim().min(1, t('admin.sso.error.required')).max(255),
      clientSecret: z.string().max(2048),
      scopes: z.string(),
      enabled: z.boolean(),
      allowSignUp: z.boolean(),
      allowAccountLinking: z.boolean(),
      pkce: z.boolean(),
      roleSync: z.boolean(),
      roleClaim: z.string().trim().max(100),
      adminRoleValues: z.string(),
      allowedRoleValues: z.string(),
    })
    .superRefine((values, ctx) => {
      const required = t('admin.sso.error.required');
      if (!editing && !PROVIDER_ID.test(values.providerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['providerId'],
          message: t('admin.sso.error.providerId'),
        });
      }
      if (!editing && !values.clientSecret) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['clientSecret'], message: required });
      }
      if (values.type === SsoProviderType.entra) {
        if (!values.tenantId) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tenantId'], message: required });
        }
      } else if (!/^https:\/\/[^\s]+$/.test(values.issuerUrl)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['issuerUrl'],
          message: t('admin.sso.error.issuerUrl'),
        });
      }
      if (
        (values.roleSync || splitList(values.allowedRoleValues).length) &&
        !values.roleClaim
      ) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['roleClaim'], message: required });
      }
      if (values.roleSync) {
        if (!splitList(values.adminRoleValues).length) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['adminRoleValues'], message: required });
        }
      }
      // Google's issuer serves every Google account: sign-up needs the
      // Workspace domain as a required value
      if (
        values.type === SsoProviderType.google &&
        values.allowSignUp &&
        !splitList(values.allowedRoleValues).length
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allowedRoleValues'],
          message: t('admin.sso.error.googleDomain'),
        });
      }
    });

type FormValues = z.infer<ReturnType<typeof createSchema>>;

const defaultsFor = (provider?: SsoProviderResponseDto): FormValues => {
  if (provider) {
    return {
      type: provider.type,
      providerId: provider.providerId,
      name: provider.name,
      tenantId: provider.tenantId ?? '',
      issuerUrl: provider.issuerUrl ?? '',
      clientId: provider.clientId,
      clientSecret: '',
      scopes: provider.scopes.join(' '),
      enabled: provider.enabled,
      allowSignUp: provider.allowSignUp,
      allowAccountLinking: provider.allowAccountLinking,
      pkce: provider.pkce,
      roleSync: provider.roleSync,
      roleClaim: provider.roleClaim,
      adminRoleValues: provider.adminRoleValues.join(', '),
      allowedRoleValues: provider.allowedRoleValues.join(', '),
    };
  }
  const preset = SSO_PRESETS.entra;
  return {
    type: SsoProviderType.entra,
    providerId: preset.providerId,
    name: preset.name,
    tenantId: '',
    issuerUrl: '',
    clientId: '',
    clientSecret: '',
    scopes: 'openid profile email',
    enabled: true,
    allowSignUp: preset.allowSignUp,
    allowAccountLinking: false,
    pkce: true,
    roleSync: preset.roleSync,
    roleClaim: preset.roleClaim,
    adminRoleValues: preset.adminRoleValues,
    allowedRoleValues: preset.allowedRoleValues,
  };
};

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

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <div className="flex gap-2">
        <Input readOnly value={value} className="flex-1 font-mono text-xs" />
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

function SwitchField({
  id,
  label,
  hint,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <Label htmlFor={id} className="flex cursor-pointer flex-col items-start gap-1">
        <span className="font-medium">{label}</span>
        <span className="text-sm font-normal text-muted-foreground">{hint}</span>
      </Label>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

interface SsoProviderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The provider to edit; a new one is created when left out */
  provider?: SsoProviderResponseDto;
}

export function SsoProviderDialog({
  open,
  onOpenChange,
  provider,
}: SsoProviderDialogProps) {
  const t = useT();
  const editing = !!provider;
  const schema = useMemo(() => createSchema(t, editing), [t, editing]);
  const queryClient = useQueryClient();
  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: defaultsFor(provider),
  });

  useEffect(() => {
    if (open) form.reset(defaultsFor(provider));
  }, [open, provider, form]);

  const [type, providerId, roleSync, allowAccountLinking] = useWatch({
    control: form.control,
    name: ['type', 'providerId', 'roleSync', 'allowAccountLinking'],
  });
  const preset = SSO_PRESETS[type];

  const onSuccess = () => {
    toast.success(t('admin.sso.saved'));
    onOpenChange(false);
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
  const create = useSsoProvidersControllerCreate({ mutation: { onSuccess, onError } });
  const update = useSsoProvidersControllerUpdate({ mutation: { onSuccess, onError } });
  const isPending = create.isPending || update.isPending;

  /** Switching type fills in that type's defaults while they are untouched */
  const changeType = (next: SsoProviderType) => {
    const nextPreset = SSO_PRESETS[next];
    form.setValue('type', next);
    if (!editing) {
      if (!form.getFieldState('name').isDirty) form.setValue('name', nextPreset.name);
      if (!form.getFieldState('providerId').isDirty) {
        form.setValue('providerId', nextPreset.providerId);
      }
    }
    // A new provider takes the type's role and sign-up defaults; an edited
    // one keeps what the admin set
    if (!editing) {
      form.setValue('roleClaim', nextPreset.roleClaim);
      form.setValue('roleSync', nextPreset.roleSync);
      form.setValue('adminRoleValues', nextPreset.adminRoleValues);
      form.setValue('allowedRoleValues', nextPreset.allowedRoleValues);
      form.setValue('allowSignUp', nextPreset.allowSignUp);
    }
    form.clearErrors();
  };

  function onSubmit(values: FormValues) {
    const isEntra = values.type === SsoProviderType.entra;
    const body = {
      name: values.name,
      type: values.type,
      tenantId: isEntra ? values.tenantId : null,
      issuerUrl: isEntra ? null : values.issuerUrl,
      clientId: values.clientId,
      scopes: splitList(values.scopes),
      enabled: values.enabled,
      allowSignUp: values.allowSignUp,
      allowAccountLinking: values.allowAccountLinking,
      pkce: values.pkce,
      roleSync: values.roleSync,
      roleClaim: values.roleClaim || 'roles',
      adminRoleValues: splitList(values.adminRoleValues),
      allowedRoleValues: splitList(values.allowedRoleValues),
    };
    if (provider) {
      update.mutate({
        id: provider.id,
        data: {
          ...body,
          ...(values.clientSecret ? { clientSecret: values.clientSecret } : {}),
        },
      });
    } else {
      create.mutate({
        data: {
          ...body,
          providerId: values.providerId,
          clientSecret: values.clientSecret,
        },
      });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {editing ? t('admin.sso.editTitle') : t('admin.sso.addTitle')}
          </DialogTitle>
          <DialogDescription>{t('admin.sso.dialogDescription')}</DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            id="sso-provider-form"
            onSubmit={form.handleSubmit(onSubmit)}
            className="space-y-5"
          >
            <div className="grid items-start gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="type"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('admin.sso.field.type')}</FormLabel>
                    <Select
                      value={field.value}
                      onValueChange={(value) => changeType(value as SsoProviderType)}
                    >
                      <FormControl>
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {Object.values(SsoProviderType).map((value) => (
                          <SelectItem key={value} value={value}>
                            {SSO_PRESETS[value].label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('admin.sso.field.name')}</FormLabel>
                    <FormControl>
                      <Input {...field} />
                    </FormControl>
                    <FormDescription>{t('admin.sso.field.nameHint')}</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <FormField
              control={form.control}
              name="providerId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('admin.sso.field.providerId')}</FormLabel>
                  <FormControl>
                    <Input {...field} disabled={editing} className="font-mono" />
                  </FormControl>
                  <FormDescription>{t('admin.sso.field.providerIdHint')}</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <CopyField
              label={t('admin.sso.field.redirectUri')}
              value={ssoCallbackUrl(providerId, provider)}
            />

            {type === SsoProviderType.entra ? (
              <>
                <FormField
                  control={form.control}
                  name="tenantId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('admin.sso.field.tenantId')}</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          placeholder="00000000-0000-0000-0000-000000000000"
                          className="font-mono"
                        />
                      </FormControl>
                      <FormDescription>{t('admin.sso.field.tenantIdHint')}</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Alert>
                  <AlertDescription className="space-y-1 text-sm">
                    <p>{t('admin.sso.entraHelp.register')}</p>
                    <p>{t('admin.sso.entraHelp.roles')}</p>
                    <p>{t('admin.sso.entraHelp.assignment')}</p>
                  </AlertDescription>
                </Alert>
              </>
            ) : (
              <FormField
                control={form.control}
                name="issuerUrl"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('admin.sso.field.issuerUrl')}</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        placeholder={preset.issuerPlaceholder}
                        className="font-mono"
                      />
                    </FormControl>
                    <FormDescription>{t('admin.sso.field.issuerUrlHint')}</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}

            <div className="grid items-start gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="clientId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('admin.sso.field.clientId')}</FormLabel>
                    <FormControl>
                      <Input {...field} className="font-mono" autoComplete="off" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="clientSecret"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('admin.sso.field.clientSecret')}</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        type="password"
                        autoComplete="new-password"
                        placeholder={
                          provider?.hasClientSecret
                            ? t('admin.sso.field.clientSecretSaved')
                            : undefined
                        }
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <FormField
              control={form.control}
              name="scopes"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('admin.sso.field.scopes')}</FormLabel>
                  <FormControl>
                    <Input {...field} className="font-mono" />
                  </FormControl>
                  <FormDescription>{t('admin.sso.field.scopesHint')}</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="space-y-4 rounded-lg border p-4">
              <FormField
                control={form.control}
                name="enabled"
                render={({ field }) => (
                  <SwitchField
                    id="sso-enabled"
                    label={t('admin.sso.field.enabled')}
                    hint={t('admin.sso.field.enabledHint')}
                    checked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
              <FormField
                control={form.control}
                name="allowSignUp"
                render={({ field }) => (
                  <SwitchField
                    id="sso-allow-sign-up"
                    label={t('admin.sso.field.allowSignUp')}
                    hint={t('admin.sso.field.allowSignUpHint')}
                    checked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
              <FormField
                control={form.control}
                name="allowAccountLinking"
                render={({ field }) => (
                  <SwitchField
                    id="sso-allow-linking"
                    label={t('admin.sso.field.allowAccountLinking')}
                    hint={t('admin.sso.field.allowAccountLinkingHint')}
                    checked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
              {allowAccountLinking && (
                <Alert>
                  <TriangleAlert />
                  <AlertDescription>{t('admin.sso.field.allowAccountLinkingWarning')}</AlertDescription>
                </Alert>
              )}
              <FormField
                control={form.control}
                name="pkce"
                render={({ field }) => (
                  <SwitchField
                    id="sso-pkce"
                    label={t('admin.sso.field.pkce')}
                    hint={t('admin.sso.field.pkceHint')}
                    checked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
            </div>

            <div className="space-y-4 rounded-lg border p-4">
              <FormField
                control={form.control}
                name="roleSync"
                render={({ field }) => (
                  <SwitchField
                    id="sso-role-sync"
                    label={t('admin.sso.field.roleSync')}
                    hint={t('admin.sso.field.roleSyncHint')}
                    checked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
              <div className="grid items-start gap-4 sm:grid-cols-2">
                <FormField
                  control={form.control}
                  name="roleClaim"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('admin.sso.field.roleClaim')}</FormLabel>
                      <FormControl>
                        <Input {...field} className="font-mono" />
                      </FormControl>
                      <FormDescription>{t('admin.sso.field.roleClaimHint')}</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="allowedRoleValues"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('admin.sso.field.allowedRoleValues')}</FormLabel>
                      <FormControl>
                        <Input {...field} className="font-mono" />
                      </FormControl>
                      <FormDescription>{t('admin.sso.field.allowedRoleValuesHint')}</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                {roleSync && (
                  <FormField
                    control={form.control}
                    name="adminRoleValues"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{t('admin.sso.field.adminRoleValues')}</FormLabel>
                        <FormControl>
                          <Input {...field} className="font-mono" />
                        </FormControl>
                        <FormDescription>{t('admin.sso.field.adminRoleValuesHint')}</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}
              </div>
            </div>
          </form>
        </Form>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="sso-provider-form" disabled={isPending}>
            {isPending && <Loader2 className="animate-spin" />}
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

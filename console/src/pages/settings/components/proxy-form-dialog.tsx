import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { t as translate, useT } from '@/lib/i18n-dictionary';
import {
  CreateWorkspaceProxyDtoProtocol,
  useWorkspaceProxiesControllerCreate,
  useWorkspaceProxiesControllerUpdate,
  type UpdateWorkspaceProxyDto,
  type WorkspaceProxyResponseDto,
} from '@/services/apis/gen/queries';
import { zodResolver } from '@hookform/resolvers/zod';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { apiMessage, isCleartextProtocol } from './proxy-utils';

const PROTOCOLS = Object.values(CreateWorkspaceProxyDtoProtocol);

// Loose mirror of the server rules: the server stays authoritative.
const makeSchema = () =>
  z
    .object({
      name: z.string().trim().min(1, translate('settings.proxies.form.nameRequired')),
      protocol: z.enum(['http', 'https', 'socks5']),
      host: z.string().trim().min(1, translate('settings.proxies.form.hostRequired')),
      port: z.string().refine((v) => {
        const n = Number(v);
        return /^\d+$/.test(v) && n >= 1 && n <= 65535;
      }, translate('settings.proxies.form.portInvalid')),
      username: z.string(),
      password: z.string(),
      clearCredentials: z.boolean(),
    })
    .superRefine((v, ctx) => {
      if (!v.clearCredentials && !v.username !== !v.password) {
        ctx.addIssue({
          code: 'custom',
          path: [v.username ? 'password' : 'username'],
          message: translate('settings.proxies.form.credentialsPair'),
        });
      }
    });
type FormValues = z.infer<ReturnType<typeof makeSchema>>;

interface ProxyFormDialogProps {
  /** The proxy to edit; omit to create one. */
  proxy?: WorkspaceProxyResponseDto;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

/** Mounted only while open, so every opening starts from a fresh, credential-free form. */
export function ProxyFormDialog({ proxy, onOpenChange, onSaved }: ProxyFormDialogProps) {
  const t = useT();
  const [serverError, setServerError] = useState<string>();
  const form = useForm<FormValues>({
    resolver: zodResolver(makeSchema()),
    defaultValues: {
      name: proxy?.name ?? '',
      protocol: proxy?.protocol ?? 'http',
      host: proxy?.host ?? '',
      port: proxy ? String(proxy.port) : '',
      // Credentials are write-only: never prefilled.
      username: '',
      password: '',
      clearCredentials: false,
    },
  });
  const { mutate: create, isPending: creating } = useWorkspaceProxiesControllerCreate();
  const { mutate: update, isPending: updating } = useWorkspaceProxiesControllerUpdate();

  const [protocol, username, password, clearCredentials] = form.watch([
    'protocol',
    'username',
    'password',
    'clearCredentials',
  ]);
  const keepsStoredCredentials = !!proxy?.hasCredentials && !clearCredentials;
  const showCleartext =
    isCleartextProtocol(protocol) && (!!username || !!password || keepsStoredCredentials);

  const callbacks = {
    onSuccess: () => {
      toast.success(translate(proxy ? 'settings.proxies.updated' : 'settings.proxies.created'));
      onSaved();
      onOpenChange(false);
    },
    onError: (error: unknown) =>
      setServerError(apiMessage(error, translate('settings.proxies.saveFailed'))),
  };

  function onSubmit(values: FormValues) {
    setServerError(undefined);
    const port = Number(values.port);
    const credentials =
      values.username && values.password
        ? { username: values.username, password: values.password }
        : {};

    if (!proxy) {
      create(
        {
          data: {
            name: values.name,
            protocol: values.protocol,
            host: values.host,
            port,
            ...credentials,
          },
        },
        callbacks,
      );
      return;
    }

    // Only changed fields, so the audit trail records real changes.
    const data: UpdateWorkspaceProxyDto = {};
    if (values.name !== proxy.name) data.name = values.name;
    if (values.protocol !== proxy.protocol) data.protocol = values.protocol;
    if (values.host !== proxy.host) data.host = values.host;
    if (port !== proxy.port) data.port = port;
    // The server rejects clearCredentials together with new credentials.
    if (values.clearCredentials) data.clearCredentials = true;
    else Object.assign(data, credentials);
    update({ id: proxy.id, data }, callbacks);
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t(proxy ? 'settings.proxies.form.editTitle' : 'settings.proxies.form.createTitle')}
          </DialogTitle>
          {!proxy && (
            <DialogDescription>{t('settings.proxies.form.description')}</DialogDescription>
          )}
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('settings.proxies.form.name')}</FormLabel>
                  <FormControl>
                    <Input {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="grid grid-cols-[8rem_1fr_6rem] gap-3">
              <FormField
                control={form.control}
                name="protocol"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('settings.proxies.form.protocol')}</FormLabel>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl>
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {PROTOCOLS.map((p) => (
                          <SelectItem key={p} value={p}>
                            {p.toUpperCase()}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="host"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('settings.proxies.form.host')}</FormLabel>
                    <FormControl>
                      <Input placeholder="proxy.example.com" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="port"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('settings.proxies.form.port')}</FormLabel>
                    <FormControl>
                      <Input inputMode="numeric" placeholder="8080" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <FormField
                control={form.control}
                name="username"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('settings.proxies.form.username')}</FormLabel>
                    <FormControl>
                      <Input autoComplete="off" disabled={clearCredentials} {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('settings.proxies.form.password')}</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        autoComplete="new-password"
                        disabled={clearCredentials}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            <p className="text-sm text-muted-foreground">
              {t(
                proxy?.hasCredentials
                  ? 'settings.proxies.form.keepCredentials'
                  : 'settings.proxies.form.credentialsHint',
              )}
            </p>
            {proxy?.hasCredentials && (
              <FormField
                control={form.control}
                name="clearCredentials"
                render={({ field }) => (
                  <FormItem className="flex flex-row items-center gap-2">
                    <FormControl>
                      <Checkbox
                        checked={field.value}
                        onCheckedChange={(checked) => {
                          const on = checked === true;
                          field.onChange(on);
                          if (on) {
                            form.setValue('username', '');
                            form.setValue('password', '');
                            form.clearErrors(['username', 'password']);
                          }
                        }}
                      />
                    </FormControl>
                    <FormLabel className="font-normal">
                      {t('settings.proxies.form.removeCredentials')}
                    </FormLabel>
                  </FormItem>
                )}
              />
            )}
            {showCleartext && (
              <p className="flex items-start gap-2 text-sm text-amber-600 dark:text-amber-500">
                <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                {t('settings.proxies.cleartext')}
              </p>
            )}
            {serverError && (
              <p role="alert" className="text-sm text-destructive">
                {serverError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={creating || updating}>
                {t(proxy ? 'common.save' : 'common.create')}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

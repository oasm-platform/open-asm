import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OpenLink } from '@/components/ui/open-link';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT, type TFunction, type TVars } from '@/lib/i18n-dictionary';
import {
  getAdminEnrichmentControllerGetCatalogQueryKey,
  useAdminEnrichmentControllerGetCatalog,
  useAdminEnrichmentControllerSetCredential,
  useAdminEnrichmentControllerTestProvider,
  useAdminEnrichmentControllerUpdateTarget,
  type EnrichmentCatalogDto,
  type EnrichmentProviderDto,
  type EnrichmentProviderSettingDto,
  type EnrichmentTargetDto,
  type TestEnrichmentProviderResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  CircleSlash,
  Loader2,
  PlugZap,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

/**
 * A translation, or `fallback` when the dictionary has none: providers and
 * targets bring an English text of their own, so a new one shows up before
 * anyone translates it.
 */
export const tOr = (
  t: TFunction,
  key: string,
  fallback: string,
  vars?: TVars,
) => {
  const text = t(key, vars);
  return text === key ? fallback : text;
};

/** Texts of a target: `admin.enrichment.target.<id>.*`, else the generic one. */
const targetText = (t: TFunction, target: string) => ({
  title: tOr(t, `admin.enrichment.target.${target}.title`, target.toUpperCase()),
  description: tOr(t, `admin.enrichment.target.${target}.description`, ''),
  enable: tOr(
    t,
    `admin.enrichment.target.${target}.enable`,
    t('admin.enrichment.enable'),
  ),
  providersHint: tOr(
    t,
    `admin.enrichment.target.${target}.providersHint`,
    t('admin.enrichment.providersHint'),
  ),
});

interface FormState {
  enabled: boolean;
  providers: EnrichmentProviderSettingDto[];
  cacheHours: string;
  /** New credential typed per provider; empty keeps the saved one */
  credentials: Record<string, string>;
  /** Saved credentials the admin asked to remove */
  remove: Record<string, boolean>;
}

const toForm = (target: EnrichmentTargetDto): FormState => ({
  enabled: target.enabled,
  providers: target.providers.map(({ id, enabled }) => ({ id, enabled })),
  cacheHours: String(target.cacheHours),
  credentials: {},
  remove: {},
});

const errorMessage = (error: unknown, fallback: string) =>
  (error as AxiosError<{ message?: string | string[] }>).response?.data
    ?.message?.toString() ?? fallback;

function TestResult({
  target,
  result,
}: {
  target: string;
  result: TestEnrichmentProviderResponseDto;
}) {
  const t = useT();
  const { status, error } = result.result;
  const vars = { ms: result.durationMs, value: result.value };
  const Icon =
    status === 'ok' ? CheckCircle2 : status === 'not_found' ? CircleSlash : XCircle;
  const tone =
    status === 'ok'
      ? 'text-emerald-600 dark:text-emerald-400'
      : status === 'not_found'
        ? 'text-muted-foreground'
        : 'text-destructive';
  const text =
    status === 'not_found'
      ? tOr(
          t,
          `admin.enrichment.target.${target}.testNotFound`,
          t('admin.enrichment.test.not_found', vars),
          vars,
        )
      : t(`admin.enrichment.test.${status}`, vars);
  return (
    <span className={`flex items-start gap-1.5 text-xs ${tone}`}>
      <Icon className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {text}
        {error && ` ${error}`}
      </span>
    </span>
  );
}

/**
 * One kind of value (CVE ids, ...): whether it is enriched, by which
 * providers in which order, with which credentials. Built only from the
 * catalog, so a new provider or target needs no change here.
 */
function TargetSettings({ target }: { target: EnrichmentTargetDto }) {
  const t = useT();
  const queryClient = useQueryClient();
  const { mutateAsync: updateTarget } = useAdminEnrichmentControllerUpdateTarget();
  const { mutateAsync: setCredential } = useAdminEnrichmentControllerSetCredential();
  const { mutateAsync: runTest } = useAdminEnrichmentControllerTestProvider();
  const text = targetText(t, target.id);
  const byId = useMemo(
    () => new Map(target.providers.map((provider) => [provider.id, provider])),
    [target.providers],
  );

  const initial = useMemo(() => toForm(target), [target]);
  const [form, setForm] = useState<FormState>(initial);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<
    Record<string, TestEnrichmentProviderResponseDto>
  >({});
  useEffect(() => setForm(initial), [initial]);

  const hours = Number(form.cacheHours);
  const hoursValid = Number.isInteger(hours) && hours >= 1 && hours <= 720;
  const settingsDirty =
    form.enabled !== initial.enabled ||
    form.cacheHours !== initial.cacheHours ||
    JSON.stringify(form.providers) !== JSON.stringify(initial.providers);
  const credentialChanges = target.providers
    .filter((provider) => provider.credential)
    .flatMap(({ id }): { id: string; value: string | null }[] => {
      if (form.remove[id]) return [{ id, value: null }];
      const value = form.credentials[id]?.trim();
      return value ? [{ id, value }] : [];
    });
  const dirty = settingsDirty || credentialChanges.length > 0;

  const nameOf = (id: string) => byId.get(id)?.name ?? id;

  const move = (index: number, by: -1 | 1) =>
    setForm((current) => {
      const providers = [...current.providers];
      const [item] = providers.splice(index, 1);
      providers.splice(index + by, 0, item);
      return { ...current, providers };
    });

  const toggle = (id: string, enabled: boolean) =>
    setForm((current) => ({
      ...current,
      providers: current.providers.map((provider) =>
        provider.id === id ? { ...provider, enabled } : provider,
      ),
    }));

  const typeCredential = (id: string, value: string) =>
    setForm((current) => ({
      ...current,
      credentials: { ...current.credentials, [id]: value },
      remove: { ...current.remove, [id]: false },
    }));

  const removeCredential = (id: string) =>
    setForm((current) => ({
      ...current,
      credentials: { ...current.credentials, [id]: '' },
      remove: { ...current.remove, [id]: true },
    }));

  const test = async (provider: string) => {
    setTesting(provider);
    try {
      const result = await runTest({ target: target.id, provider, data: {} });
      setResults((current) => ({ ...current, [provider]: result }));
    } catch (error) {
      toast.error(errorMessage(error, t('admin.enrichment.test.failed')));
    } finally {
      setTesting(null);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      let catalog: EnrichmentCatalogDto | undefined;
      if (settingsDirty) {
        catalog = await updateTarget({
          target: target.id,
          data: {
            enabled: form.enabled,
            cacheHours: hours,
            providers: form.providers,
          },
        });
      }
      for (const { id, value } of credentialChanges) {
        catalog = await setCredential({ provider: id, data: { value } });
      }
      if (catalog) {
        queryClient.setQueryData(
          getAdminEnrichmentControllerGetCatalogQueryKey(),
          catalog,
        );
      }
      setResults({});
      toast.success(t('admin.enrichment.saved'));
    } catch (error) {
      toast.error(errorMessage(error, t('admin.enrichment.saveFailed')));
      // Part of the save may have gone through
      await queryClient.invalidateQueries({
        queryKey: getAdminEnrichmentControllerGetCatalogQueryKey(),
      });
    } finally {
      setSaving(false);
    }
  };

  const credentialRow = (provider: EnrichmentProviderDto) => {
    const { id, credential } = provider;
    if (!credential) return null;
    const saved = credential.configured && !form.remove[id];
    const placeholder = tOr(
      t,
      `admin.enrichment.providerKey.${id}`,
      t('admin.enrichment.keyPlaceholder'),
    );
    return (
      <div className="flex flex-wrap items-center gap-2 pl-9">
        <Input
          type="password"
          autoComplete="new-password"
          className="max-w-sm"
          value={form.credentials[id] ?? ''}
          onChange={(event) => typeCredential(id, event.target.value)}
          placeholder={saved ? t('admin.enrichment.keySaved') : placeholder}
          aria-label={placeholder}
          disabled={saving}
        />
        {saved && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => removeCredential(id)}
            disabled={saving}
          >
            {t('admin.enrichment.removeKey')}
          </Button>
        )}
        {form.remove[id] && (
          <span className="text-xs text-muted-foreground">
            {t('admin.enrichment.keyRemovedOnSave')}
          </span>
        )}
        {credential.helpUrl && (
          <OpenLink
            href={credential.helpUrl}
            className="text-xs text-muted-foreground"
          >
            {new URL(credential.helpUrl).hostname}
          </OpenLink>
        )}
      </div>
    );
  };

  return (
    <Card className="gap-6" data-testid={`enrichment-target-${target.id}`}>
      <CardHeader>
        <CardTitle>{text.title}</CardTitle>
        {text.description && (
          <CardDescription>{text.description}</CardDescription>
        )}
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor={`enrichment-${target.id}-enabled`}>{text.enable}</Label>
            <p className="text-sm text-muted-foreground">
              {t('admin.enrichment.enableHint')}
            </p>
          </div>
          <Switch
            id={`enrichment-${target.id}-enabled`}
            checked={form.enabled}
            onCheckedChange={(enabled) => setForm({ ...form, enabled })}
            disabled={saving}
          />
        </div>

        <div className="space-y-2">
          <div className="space-y-1">
            <Label>{t('admin.enrichment.providers')}</Label>
            <p className="text-sm text-muted-foreground">{text.providersHint}</p>
          </div>
          <ol className="divide-y rounded-lg border">
            {form.providers.map((setting, index) => {
              const provider = byId.get(setting.id);
              if (!provider) return null;
              const result = results[setting.id];
              const name = provider.name;
              return (
                <li
                  key={setting.id}
                  className="flex flex-col gap-3 p-3"
                  data-testid={`enrichment-provider-${setting.id}`}
                >
                  <div className="flex items-start gap-3">
                    <div className="flex flex-col">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        onClick={() => move(index, -1)}
                        disabled={index === 0 || saving}
                        aria-label={t('admin.enrichment.moveUp', { source: name })}
                      >
                        <ArrowUp className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        onClick={() => move(index, 1)}
                        disabled={index === form.providers.length - 1 || saving}
                        aria-label={t('admin.enrichment.moveDown', { source: name })}
                      >
                        <ArrowDown className="size-3.5" />
                      </Button>
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {index + 1}.
                        </span>
                        <OpenLink href={provider.homepage} className="font-medium">
                          {name}
                        </OpenLink>
                        {provider.credential && (
                          <Badge tone="neutral" appearance="outline">
                            {provider.credential.required
                              ? t('admin.enrichment.keyRequired')
                              : t('admin.enrichment.keyOptional')}
                          </Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground">
                        {tOr(
                          t,
                          `admin.enrichment.provider.${setting.id}`,
                          provider.description,
                        )}
                      </p>
                      {result && <TestResult target={target.id} result={result} />}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void test(setting.id)}
                        disabled={testing !== null}
                      >
                        {testing === setting.id ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <PlugZap className="size-3.5" />
                        )}
                        {t('admin.enrichment.test.button')}
                      </Button>
                      <Switch
                        checked={setting.enabled}
                        onCheckedChange={(enabled) => toggle(setting.id, enabled)}
                        disabled={saving}
                        aria-label={t('admin.enrichment.toggleProvider', {
                          source: nameOf(setting.id),
                        })}
                      />
                    </div>
                  </div>
                  {credentialRow(provider)}
                </li>
              );
            })}
          </ol>
          <p className="text-xs text-muted-foreground">
            {tOr(
              t,
              `admin.enrichment.target.${target.id}.testHint`,
              t('admin.enrichment.testHint', { value: target.sampleValue }),
              { value: target.sampleValue },
            )}
          </p>
        </div>

        <div className="max-w-xs space-y-1">
          <Label htmlFor={`enrichment-${target.id}-cache`}>
            {t('admin.enrichment.cacheHours')}
          </Label>
          <Input
            id={`enrichment-${target.id}-cache`}
            inputMode="numeric"
            value={form.cacheHours}
            onChange={(event) =>
              setForm({ ...form, cacheHours: event.target.value })
            }
            aria-invalid={!hoursValid}
            disabled={saving}
          />
          <p
            className={`text-xs ${hoursValid ? 'text-muted-foreground' : 'text-destructive'}`}
          >
            {t('admin.enrichment.cacheHoursHint')}
          </p>
        </div>
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setForm(initial)}
          disabled={!dirty || saving}
        >
          {t('admin.enrichment.reset')}
        </Button>
        <Button
          type="button"
          onClick={() => void save()}
          disabled={!dirty || !hoursValid || saving}
        >
          {saving && <Loader2 className="size-4 animate-spin" />}
          {t('admin.enrichment.save')}
        </Button>
      </CardFooter>
    </Card>
  );
}

/**
 * Enrichment settings (`/admin/enrichment`): one card per kind of value,
 * in tabs once there is more than one.
 */
export default function EnrichmentSettings() {
  const t = useT();
  const { data, isLoading } = useAdminEnrichmentControllerGetCatalog();

  if (isLoading || !data) {
    return <Skeleton className="h-[640px] w-full rounded-xl" />;
  }
  const { targets } = data;
  if (targets.length === 1) return <TargetSettings target={targets[0]} />;

  return (
    <Tabs defaultValue={targets[0]?.id} validValues={targets.map((x) => x.id)} tabParam="target">
      <TabsList>
        {targets.map((target) => (
          <TabsTrigger key={target.id} value={target.id} className="hover:cursor-pointer">
            {targetText(t, target.id).title}
          </TabsTrigger>
        ))}
      </TabsList>
      {targets.map((target) => (
        <TabsContent key={target.id} value={target.id}>
          <TargetSettings target={target} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

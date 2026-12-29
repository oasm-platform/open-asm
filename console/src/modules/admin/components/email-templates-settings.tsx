import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n-dictionary';
import {
  type EmailTemplateDto,
  type EmailTemplateEventDto,
  getSystemConfigsControllerGetSettingsQueryKey,
  useSystemConfigsControllerGetSettings,
  useSystemConfigsControllerListEmailTemplateEvents,
  useSystemConfigsControllerPresignEmailImage,
  useSystemConfigsControllerSendEmailTemplateTest,
  useSystemConfigsControllerUpdateSettings,
} from '@/services/apis/gen/queries';
import { uploadToPresignedUrl } from '@/services/storage';
import { useSession } from '@/utils/authClient';
import { resolveClientUrl } from '@/utils/storage-url';
import type { AxiosError } from 'axios';
import {
  Bold,
  Braces,
  Eye,
  ImagePlus,
  Info,
  Italic,
  KeyRound,
  Link2,
  List as ListIcon,
  ListOrdered,
  Loader2,
  Mail,
  MailCheck,
  RotateCcw,
  Save,
  Send,
  Underline,
  Undo2,
} from 'lucide-react';
import {
  type ChangeEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  buildEmailPreviewHtml,
  sanitizeEmailHtml,
} from './email-template-utils';

const IMAGE_MAX_SIZE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const errorMessage = (error: unknown, fallback: string) =>
  (error as AxiosError<{ message?: string }>).response?.data?.message ??
  fallback;

const toolbarButtonClass =
  'inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground hover:shadow-sm disabled:pointer-events-none disabled:opacity-50';

interface RichTextEditorProps {
  html: string;
  editorRef: RefObject<HTMLDivElement | null>;
  onChange: (html: string) => void;
  onRememberSelection: () => void;
  placeholder: string;
}

/**
 * Uncontrolled contenteditable: the parent remounts it with a new `key` when
 * the selected event or template changes, so React never rewrites innerHTML
 * mid-typing (which would reset the caret).
 */
function RichTextEditor({
  html,
  editorRef,
  onChange,
  onRememberSelection,
  placeholder,
}: RichTextEditorProps) {
  const [initialHtml] = useState(() => sanitizeEmailHtml(html));
  return (
    <div className="bg-muted/20 p-3">
      <div
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={placeholder}
        data-placeholder={placeholder}
        className="min-h-72 w-full rounded-lg bg-white px-6 py-5 text-sm leading-relaxed text-[#475569] shadow-sm outline-none [&_a]:text-[#3471ff] [&_a]:underline [&_img]:my-2 [&_img]:max-w-full [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5"
        onInput={(event) =>
          onChange(sanitizeEmailHtml(event.currentTarget.innerHTML))
        }
        onKeyUp={onRememberSelection}
        onMouseUp={onRememberSelection}
        onBlur={onRememberSelection}
        dangerouslySetInnerHTML={{ __html: initialHtml }}
      />
    </div>
  );
}

/**
 * Auth email templates (`settings.emailTemplates.templates`). Each auth event
 * supplies a fixed list of variables; an event without a saved template uses
 * its built-in default. Edits are kept locally and saved as one list; a draft
 * can be test-sent without saving it first.
 */
export default function EmailTemplatesSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const { data: settings, isLoading } = useSystemConfigsControllerGetSettings();
  const { data: eventsData, isLoading: eventsLoading } =
    useSystemConfigsControllerListEmailTemplateEvents();
  const updateSettings = useSystemConfigsControllerUpdateSettings();
  const sendTemplateTest = useSystemConfigsControllerSendEmailTemplateTest();
  const presignImage = useSystemConfigsControllerPresignEmailImage();

  const events = useMemo(
    () => eventsData?.events ?? [],
    [eventsData?.events],
  );
  const [items, setItems] = useState<EmailTemplateDto[]>([]);
  const [savedJson, setSavedJson] = useState('[]');
  const [selectedEvent, setSelectedEvent] = useState<string | null>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const [recipientInput, setRecipientInput] = useState<string>();
  const [uploading, setUploading] = useState(false);

  const editorRef = useRef<HTMLDivElement>(null);
  const savedRange = useRef<Range | null>(null);
  const imageInput = useRef<HTMLInputElement>(null);

  const dirty = JSON.stringify(items) !== savedJson;

  useEffect(() => {
    if (dirty) return;
    const incoming = settings?.emailTemplates?.templates ?? [];
    const incomingJson = JSON.stringify(incoming);
    if (incomingJson === savedJson) return;
    setItems(incoming);
    setSavedJson(incomingJson);
    // The editor snapshots its HTML on mount; remount it so a saved override
    // that arrives after the first render replaces the default body.
    setEditorRevision((value) => value + 1);
  }, [settings, dirty, savedJson]);

  useEffect(() => {
    if (selectedEvent || events.length === 0) return;
    setSelectedEvent(events[0].event);
  }, [events, selectedEvent]);

  useEffect(() => {
    savedRange.current = null;
  }, [selectedEvent]);

  const eventDef = useMemo(
    () => events.find((item) => item.event === selectedEvent) ?? null,
    [events, selectedEvent],
  );

  const override = useMemo(
    () => items.find((item) => item.event === selectedEvent) ?? null,
    [items, selectedEvent],
  );

  const effective = useMemo(() => {
    if (override) {
      return { subject: override.subject, body: override.body };
    }
    if (!eventDef) return null;
    return { subject: eventDef.defaultSubject, body: eventDef.defaultBody };
  }, [eventDef, override]);

  const sampleVariables = useMemo(
    () =>
      Object.fromEntries(
        (eventDef?.variables ?? []).map(({ name, sample }) => [
          name,
          sample,
        ]),
      ),
    [eventDef],
  );

  const previewHtml = useMemo(
    () =>
      effective
        ? buildEmailPreviewHtml(
            effective.subject,
            effective.body,
            sampleVariables,
          )
        : '',
    [effective, sampleVariables],
  );

  const recipient = recipientInput ?? session?.user?.email ?? '';

  const updateSelected = useCallback(
    (patch: Partial<EmailTemplateDto>) => {
      if (!eventDef) return;
      setItems((previous) => {
        const existing = previous.find(
          (item) => item.event === eventDef.event,
        );
        if (existing) {
          return previous.map((item) =>
            item.event === eventDef.event ? { ...item, ...patch } : item,
          );
        }
        return [
          ...previous,
          {
            event: eventDef.event,
            subject: eventDef.defaultSubject,
            body: eventDef.defaultBody,
            ...patch,
          },
        ];
      });
    },
    [eventDef],
  );

  const restoreDefault = () => {
    if (!eventDef) return;
    setItems((previous) =>
      previous.filter((item) => item.event !== eventDef.event),
    );
    setEditorRevision((value) => value + 1);
  };

  const rememberSelection = useCallback(() => {
    const editor = editorRef.current;
    const selection = window.getSelection();
    if (
      !editor ||
      !selection ||
      selection.rangeCount === 0 ||
      !editor.contains(selection.anchorNode)
    ) {
      return;
    }
    savedRange.current = selection.getRangeAt(0).cloneRange();
  }, []);

  const runCommand = useCallback(
    (command: string, value?: string) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      const range = savedRange.current;
      if (range) {
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      document.execCommand(command, false, value);
      savedRange.current = null;
      rememberSelection();
      updateSelected({ body: editor.innerHTML });
    },
    [rememberSelection, updateSelected],
  );

  const insertVariable = (name: string) => {
    runCommand('insertText', `{{${name}}}`);
  };

  const pickImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (!IMAGE_TYPES[extension] || file.size > IMAGE_MAX_SIZE_BYTES) {
      toast.error(t('admin.emailTemplates.imageUnsupported'));
      return;
    }
    setUploading(true);
    try {
      const { uploadUrl, contentType, url } =
        await presignImage.mutateAsync({ data: { fileName: file.name } });
      await uploadToPresignedUrl(uploadUrl, file, contentType);
      const imageUrl = resolveClientUrl(url) ?? url;
      runCommand(
        'insertHTML',
        `<img src="${imageUrl.replace(/"/g, '&quot;')}" alt="" style="max-width:100%;height:auto;" />`,
      );
    } catch {
      toast.error(t('admin.emailTemplates.imageFailed'));
    } finally {
      setUploading(false);
    }
  };

  const discard = () => {
    const saved = JSON.parse(savedJson) as EmailTemplateDto[];
    setItems(saved);
    setEditorRevision((value) => value + 1);
  };

  const canSave =
    dirty && items.every((item) => item.subject.trim().length > 0);

  const save = () => {
    const payload = items.map((item) => ({
      event: item.event,
      subject: item.subject.trim(),
      body: item.body,
    }));
    const payloadJson = JSON.stringify(payload);
    updateSettings.mutate(
      { data: { emailTemplates: { templates: payload } } },
      {
        onSuccess: () => {
          // Keep edits made while the request was in flight; they stay dirty
          // against what the server now has.
          setItems((current) =>
            JSON.stringify(current) === payloadJson ? payload : current,
          );
          setSavedJson(payloadJson);
          toast.success(t('admin.emailTemplates.saved'));
          void queryClient.invalidateQueries({
            queryKey: getSystemConfigsControllerGetSettingsQueryKey(),
          });
        },
        onError: (error) => {
          toast.error(errorMessage(error, t('admin.emailTemplates.saveFailed')));
        },
      },
    );
  };

  const sendTest = () => {
    if (!eventDef || !effective) return;
    sendTemplateTest.mutate(
      {
        data: {
          event: eventDef.event,
          to: recipient,
          subject: effective.subject,
          body: effective.body,
        },
      },
      {
        onSuccess: () => {
          toast.success(t('admin.emailTemplates.testSent', { recipient }));
        },
        onError: (error) => {
          toast.error(errorMessage(error, t('admin.emailTemplates.testFailed')));
        },
      },
    );
  };

  if (isLoading || eventsLoading) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-14 w-full max-w-md rounded-xl" />
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
          <Skeleton className="h-[560px] rounded-xl" />
          <Skeleton className="h-[420px] rounded-xl" />
        </div>
      </div>
    );
  }

  const toolbarButtons: Array<{
    command: string;
    label: string;
    icon: ReactNode;
    value?: () => string | null;
    group?: 'list' | 'insert';
  }> = [
    {
      command: 'bold',
      label: t('admin.emailTemplates.bold'),
      icon: <Bold className="size-4" />,
    },
    {
      command: 'italic',
      label: t('admin.emailTemplates.italic'),
      icon: <Italic className="size-4" />,
    },
    {
      command: 'underline',
      label: t('admin.emailTemplates.underline'),
      icon: <Underline className="size-4" />,
    },
    {
      command: 'insertUnorderedList',
      label: t('admin.emailTemplates.bulletList'),
      icon: <ListIcon className="size-4" />,
      group: 'list',
    },
    {
      command: 'insertOrderedList',
      label: t('admin.emailTemplates.numberedList'),
      icon: <ListOrdered className="size-4" />,
      group: 'list',
    },
    {
      command: 'createLink',
      label: t('admin.emailTemplates.link'),
      icon: <Link2 className="size-4" />,
      value: () => window.prompt(t('admin.emailTemplates.linkPrompt')),
      group: 'insert',
    },
  ];

  const eventLabel = (def: EmailTemplateEventDto) =>
    t(`admin.emailTemplates.event.${def.event}`);

  const eventIcon = (event: string) =>
    event === 'password_reset' ? (
      <KeyRound className="size-4" />
    ) : (
      <MailCheck className="size-4" />
    );

  return (
    <div className="space-y-5">
      <div className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-xl border bg-muted/40 p-1.5">
        {events.map((def) => {
          const custom = items.some((item) => item.event === def.event);
          const active = def.event === selectedEvent;
          return (
            <button
              key={def.event}
              type="button"
              onClick={() => setSelectedEvent(def.event)}
              className={cn(
                'group flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-all',
                active
                  ? 'bg-background text-foreground shadow-sm ring-1 ring-border'
                  : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
              )}
            >
              <span
                className={cn(
                  'flex size-7 items-center justify-center rounded-md transition-colors',
                  active
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground',
                )}
              >
                {eventIcon(def.event)}
              </span>
              <span className="font-medium">{eventLabel(def)}</span>
              <Badge
                tone={custom ? 'primary' : 'neutral'}
                appearance={custom ? 'soft' : 'outline'}
                size="sm"
                shape="pill"
              >
                {custom
                  ? t('admin.emailTemplates.custom')
                  : t('admin.emailTemplates.default')}
              </Badge>
            </button>
          );
        })}
      </div>

      {eventDef && effective ? (
        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
          <Card className="min-w-0 gap-4 overflow-hidden py-0">
            <CardHeader className="px-4 pt-6 md:px-6">
              <CardTitle className="flex items-center gap-2 text-base">
                <span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  {eventIcon(eventDef.event)}
                </span>
                {eventLabel(eventDef)}
              </CardTitle>
              <CardDescription>
                {t('admin.emailTemplates.description')}
              </CardDescription>
              <CardAction>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={restoreDefault}
                  disabled={!override}
                >
                  <RotateCcw />
                  {t('admin.emailTemplates.restoreDefault')}
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-5 px-4 md:px-6">
              {!override && (
                <div className="flex items-start gap-2.5 rounded-lg border border-dashed bg-muted/30 px-3.5 py-3 text-sm text-muted-foreground">
                  <Info className="mt-0.5 size-4 shrink-0 text-primary/70" />
                  <p>{t('admin.emailTemplates.defaultHint')}</p>
                </div>
              )}
              <div className="grid gap-2">
                <Label
                  htmlFor="email-template-subject"
                  className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                >
                  {t('admin.emailTemplates.subject')}
                </Label>
                <Input
                  id="email-template-subject"
                  className="h-10"
                  value={effective.subject}
                  placeholder={t('admin.emailTemplates.subjectPlaceholder')}
                  onChange={(event) =>
                    updateSelected({ subject: event.target.value })
                  }
                />
              </div>

              <div className="grid gap-2">
                <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('admin.emailTemplates.body')}
                </Label>
                <div className="overflow-hidden rounded-xl border border-input bg-muted/30 shadow-sm transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50">
                  <div className="flex flex-wrap items-center gap-0.5 border-b bg-muted/50 px-2 py-1.5">
                    {toolbarButtons.map((button) => (
                      <span key={button.command} className="inline-flex items-center">
                        {button.group === 'list' &&
                          button.command === 'insertUnorderedList' && (
                            <span className="mx-1 h-5 w-px bg-border" />
                          )}
                        {button.group === 'insert' && (
                          <span className="mx-1 h-5 w-px bg-border" />
                        )}
                        <button
                          type="button"
                          title={button.label}
                          aria-label={button.label}
                          className={toolbarButtonClass}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            const value = button.value?.() ?? undefined;
                            if (button.value && !value) return;
                            runCommand(button.command, value ?? undefined);
                          }}
                        >
                          {button.icon}
                        </button>
                      </span>
                    ))}
                    <span className="mx-1 h-5 w-px bg-border" />
                    <button
                      type="button"
                      title={t('admin.emailTemplates.image')}
                      aria-label={t('admin.emailTemplates.image')}
                      className={toolbarButtonClass}
                      disabled={uploading}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        rememberSelection();
                      }}
                      onClick={() => imageInput.current?.click()}
                    >
                      {uploading ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <ImagePlus className="size-4" />
                      )}
                    </button>
                  </div>
                  <RichTextEditor
                    key={`${eventDef.event}-${editorRevision}`}
                    html={effective.body}
                    editorRef={editorRef}
                    placeholder={t('admin.emailTemplates.bodyPlaceholder')}
                    onChange={(body) => updateSelected({ body })}
                    onRememberSelection={rememberSelection}
                  />
                </div>
                <input
                  ref={imageInput}
                  type="file"
                  accept={Object.keys(IMAGE_TYPES)
                    .map((extension) => `.${extension}`)
                    .join(',')}
                  className="hidden"
                  onChange={(event) => void pickImage(event)}
                />
              </div>

              <div className="space-y-2.5 rounded-xl border bg-muted/30 p-4">
                <div className="flex items-center gap-2">
                  <Braces className="size-4 text-primary/80" />
                  <p className="text-sm font-semibold">
                    {t('admin.emailTemplates.variables')}
                  </p>
                </div>
                <p className="text-sm text-muted-foreground">
                  {t('admin.emailTemplates.variablesHint')}
                </p>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {eventDef.variables.map((variable) => (
                    <button
                      key={variable.name}
                      type="button"
                      title={variable.sample}
                      className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1 font-mono text-xs text-foreground shadow-xs transition-colors hover:border-primary/50 hover:bg-primary/5 hover:text-primary"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => insertVariable(variable.name)}
                    >
                      <span className="text-primary/60">+</span>
                      {`{{${variable.name}}}`}
                    </button>
                  ))}
                </div>
              </div>
            </CardContent>
            <CardFooter className="flex flex-wrap items-center justify-end gap-2 border-t bg-muted/20 px-4 py-3.5 md:px-6">
              <Button
                type="button"
                variant="outline"
                onClick={discard}
                disabled={!dirty || updateSettings.isPending}
              >
                <Undo2 />
                {t('admin.emailTemplates.discard')}
              </Button>
              <Button
                type="button"
                onClick={save}
                disabled={!canSave || updateSettings.isPending}
              >
                {updateSettings.isPending ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Save />
                )}
                {t('common.save')}
              </Button>
            </CardFooter>
          </Card>

          <div className="min-w-0 space-y-4 xl:sticky xl:top-4">
            <Card className="gap-3 py-4">
              <CardHeader className="px-4 md:px-5">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <Eye className="size-4 text-muted-foreground" />
                  {t('admin.emailTemplates.preview')}
                </CardTitle>
              </CardHeader>
              <CardContent className="px-4 md:px-5">
                {effective.subject.trim() || effective.body.trim() ? (
                  <div className="overflow-hidden rounded-lg border bg-white shadow-sm">
                    <div className="flex items-center gap-2 border-b bg-muted/50 px-3 py-2">
                      <span className="flex gap-1">
                        <span className="size-2 rounded-full bg-red-400/70" />
                        <span className="size-2 rounded-full bg-amber-400/70" />
                        <span className="size-2 rounded-full bg-emerald-400/70" />
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {effective.subject.trim()}
                      </span>
                    </div>
                    <iframe
                      title={t('admin.emailTemplates.preview')}
                      sandbox=""
                      srcDoc={previewHtml}
                      className="h-64 w-full bg-[#fafcfe]"
                    />
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t('admin.emailTemplates.previewEmpty')}
                  </p>
                )}
              </CardContent>
            </Card>

            <Card className="gap-3 py-4">
              <CardHeader className="px-4 md:px-5">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <Send className="size-4 text-muted-foreground" />
                  {t('admin.emailTemplates.sendTest')}
                </CardTitle>
                <CardDescription>
                  {t('admin.emailTemplates.variablesHint')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 px-4 md:px-5">
                <div className="grid gap-1.5">
                  <Label
                    htmlFor="email-template-test-to"
                    className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                  >
                    {t('admin.emailTemplates.sendTo')}
                  </Label>
                  <div className="flex gap-2">
                    <InputGroup className="flex-1">
                      <InputGroupAddon>
                        <Mail />
                      </InputGroupAddon>
                      <InputGroupInput
                        id="email-template-test-to"
                        type="email"
                        value={recipient}
                        onChange={(event) =>
                          setRecipientInput(event.target.value)
                        }
                      />
                    </InputGroup>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label={t('admin.emailTemplates.sendTest')}
                      title={t('admin.emailTemplates.sendTest')}
                      onClick={sendTest}
                      disabled={
                        !recipient ||
                        !effective.subject.trim() ||
                        sendTemplateTest.isPending
                      }
                    >
                      {sendTemplateTest.isPending ? (
                        <Loader2 className="animate-spin" />
                      ) : (
                        <Send />
                      )}
                    </Button>
                  </div>
                </div>
                <Separator />
                <dl className="space-y-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
                  {eventDef.variables.map((variable) => (
                    <div
                      key={variable.name}
                      className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
                    >
                      <dt className="font-mono text-muted-foreground">
                        {`{{${variable.name}}}`}
                      </dt>
                      <dd className="break-all text-foreground">
                        {variable.sample}
                      </dd>
                    </div>
                  ))}
                </dl>
              </CardContent>
            </Card>
          </div>
        </div>
      ) : (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            {t('admin.emailTemplates.previewEmpty')}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

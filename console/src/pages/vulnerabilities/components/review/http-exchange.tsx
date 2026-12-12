import { CodeBlockContent } from '@/components/ai-elements/code-block';
import { cn } from '@/lib/utils';
import { ChevronRight } from 'lucide-react';
import { CopyButton } from '../detail/overview-content';
import {
  formatBody,
  parseHttpMessage,
  splitTarget,
  type HttpMessage,
} from './http-message';

const chip =
  'inline-flex h-6 shrink-0 items-center rounded-md border px-2 font-mono text-xs font-semibold';

const METHOD_TONES: Record<string, string> = {
  GET: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  HEAD: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  POST: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  PUT: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  PATCH: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  DELETE: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300',
};

const statusTone = (status: number) =>
  status >= 500
    ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
    : status >= 400
      ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
      : status >= 300
        ? 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
        : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';

const caption =
  'text-[11px] font-medium uppercase tracking-wider text-muted-foreground';

/** Same surface as the shared `CodeBlock` (`bg-background`): darker than the card in dark mode. */
const surface = 'bg-background';

const code =
  'max-h-72 overflow-auto [&_pre]:!p-3 [&_pre]:!text-xs [&_code]:!text-xs';

/** Method or status plus the line it came with, e.g. `GET /orders` or `200 in 5.02 s`. */
function StartLine({ message }: { message: HttpMessage }) {
  if (message.kind === 'request' && message.method && message.target) {
    const { path } = splitTarget(message.target);
    return (
      <div className="flex min-w-0 items-start gap-2 px-3 py-2.5">
        <span
          className={cn(
            chip,
            METHOD_TONES[message.method] ?? 'bg-muted text-muted-foreground',
          )}
        >
          {message.method}
        </span>
        <span
          className="min-w-0 break-all pt-0.5 font-mono text-[13px]"
          title={message.target}
        >
          {path || '/'}
        </span>
      </div>
    );
  }
  if (message.kind === 'response' && message.status) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2.5">
        <span className={cn(chip, statusTone(message.status))}>
          {message.status}
        </span>
        {message.note && (
          <span className="min-w-0 break-words font-mono text-[13px] text-muted-foreground">
            {message.note}
          </span>
        )}
      </div>
    );
  }
  return null;
}

function Params({ target }: { target: string }) {
  const { params } = splitTarget(target);
  if (params.length === 0) return null;
  return (
    <dl className="flex flex-wrap gap-1.5 border-t px-3 py-2.5">
      {params.map((p, i) => (
        <div
          key={i}
          className="flex min-w-0 max-w-full items-baseline gap-1 rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs"
        >
          <dt className="shrink-0 text-muted-foreground">{p.name}</dt>
          {p.value && <dd className="min-w-0 break-all">= {p.value}</dd>}
        </div>
      ))}
    </dl>
  );
}

function Headers({ headers }: { headers: HttpMessage['headers'] }) {
  if (headers.length === 0) return null;
  return (
    <details className="group border-t">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
        Headers
        <span className="rounded-full bg-muted px-1.5 py-px text-[11px] tabular-nums">
          {headers.length}
        </span>
      </summary>
      <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1 px-3 pb-3 font-mono text-xs">
        {headers.map((h, i) => (
          <div key={i} className="contents">
            <dt className="text-muted-foreground">{h.name}</dt>
            <dd className="break-all">{h.value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function Body({ body, fallbackRaw }: { body: string; fallbackRaw?: boolean }) {
  if (!body) return null;
  const formatted = formatBody(body);
  return (
    <div className={cn('border-t', surface)}>
      {!fallbackRaw && (
        <div className={cn(caption, 'px-3 pt-2.5')}>
          Body
          {formatted.language && (
            <span className="ml-2 font-mono normal-case tracking-normal">
              {formatted.language}
            </span>
          )}
        </div>
      )}
      {formatted.language ? (
        <div className={code}>
          <CodeBlockContent
            code={formatted.text}
            language={formatted.language}
          />
        </div>
      ) : (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-xs leading-relaxed">
          {formatted.text}
        </pre>
      )}
    </div>
  );
}

/** One side of an exchange: titled bar with copy, start line, query, headers and body. */
export function HttpPane({
  label,
  raw,
  expect,
}: {
  label: string;
  raw: string;
  /** Which side of the exchange this is; text of the other kind reads as a note. */
  expect?: 'request' | 'response';
}) {
  const message = parseHttpMessage(raw, expect);
  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card">
      <div className="flex min-h-9 items-center justify-between gap-2 border-b bg-muted/40 pr-1.5 pl-3">
        <span className={caption}>{label}</span>
        <CopyButton text={raw} label={label} />
      </div>
      <StartLine message={message} />
      {message.kind === 'request' && message.target && (
        <Params target={message.target} />
      )}
      <Headers headers={message.headers} />
      <Body body={message.body} fallbackRaw={message.kind === 'text'} />
    </div>
  );
}

/** A request with the response it got below it, each at the full column width. */
export function HttpExchange({
  index,
  request,
  response,
  requestLabel,
  responseLabel,
}: {
  /** Shown above the pair when the evidence holds more than one exchange. */
  index?: number;
  request?: string;
  response?: string;
  requestLabel: string;
  responseLabel: string;
}) {
  return (
    <div className="flex flex-col gap-2">
      {index !== undefined && (
        <span className="font-mono text-xs font-medium text-muted-foreground">
          #{index + 1}
        </span>
      )}
      <div className="flex flex-col gap-3">
        <HttpPane label={requestLabel} raw={request ?? '—'} expect="request" />
        <HttpPane
          label={responseLabel}
          raw={response ?? '—'}
          expect="response"
        />
      </div>
    </div>
  );
}

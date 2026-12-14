import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useT } from '@/lib/i18n-dictionary';
import { agentExplorationControllerAnswerOperatorQuestion } from '@/services/apis/gen/queries';
import type { OperatorQuestionDto } from '@/services/apis/gen/queries';
import { isAxiosError } from 'axios';
import { KeyRound, Loader2, MessageCircleQuestion } from 'lucide-react';
import { useId, useRef, useState } from 'react';

const ANSWER_MAX_LENGTH = 2000;

/** 404: answered on another tab, expired, or its run ended */
const isGoneError = (error: unknown): boolean =>
  isAxiosError(error) && error.response?.status === 404;

const KIND_LABEL: Record<string, string> = {
  otp: 'agents.exploration.question.kind.otp',
  captcha: 'agents.exploration.question.kind.captcha',
  decision: 'agents.exploration.question.kind.decision',
  credential: 'agents.exploration.question.kind.credential',
};

interface OperatorQuestionCardProps {
  question: OperatorQuestionDto;
  /** The question is settled (answered, or gone): hide it and reload the exploration */
  onSettled: (questionId: string) => void;
  /** More questions are waiting behind this one */
  queueSize?: number;
}

/**
 * A question a running agent put to the operator: a code, a captcha, a
 * credential or a decision. It takes the place of the chat input, like a
 * permission prompt does.
 *
 * A sensitive answer (a code, a credential) is typed in a password field and
 * sent with a plain request: it is never put in the query or mutation cache
 * (their entries outlive the component), kept only in this field's value,
 * and wiped once the request settles.
 */
export function OperatorQuestionCard({
  question,
  onSettled,
  queueSize = 1,
}: OperatorQuestionCardProps) {
  const t = useT();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const options = question.kind === 'decision' ? (question.options ?? []) : [];

  const send = async (answer: string) => {
    const text = answer.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await agentExplorationControllerAnswerOperatorQuestion(question.id, {
        answer: text,
      });
      onSettled(question.id);
    } catch (failure) {
      if (isGoneError(failure)) {
        setError(t('agents.exploration.question.gone'));
        onSettled(question.id);
      } else {
        setError(t('agents.exploration.question.failed'));
      }
    } finally {
      // The secret leaves the DOM whether or not it was accepted
      if (inputRef.current) inputRef.current.value = '';
      setSubmitting(false);
    }
  };

  const expires = new Date(question.expiresAt);
  const expiresText = Number.isNaN(expires.getTime())
    ? null
    : expires.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <section
      role="group"
      aria-labelledby={`${inputId}-title`}
      aria-live="polite"
      data-testid="operator-question-card"
      className="rounded-2xl border border-amber-500/40 bg-card p-4 shadow-md animate-in fade-in-0 slide-in-from-bottom-2 duration-200"
    >
      <div className="flex items-center gap-2">
        <MessageCircleQuestion className="size-4 shrink-0 text-amber-500" aria-hidden />
        <h3 id={`${inputId}-title`} className="text-base font-semibold">
          {t('agents.exploration.question.title')}
        </h3>
        <span className="ml-auto rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
          {t(KIND_LABEL[question.kind] ?? KIND_LABEL.decision)}
        </span>
      </div>

      <p className="mt-2 whitespace-pre-wrap break-words text-sm">{question.question}</p>
      <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {question.agentName && (
          <span>{t('agents.exploration.question.from', { agent: question.agentName })}</span>
        )}
        {expiresText && <span>{t('agents.exploration.question.expires', { time: expiresText })}</span>}
        {queueSize > 1 && <span>{t('agents.approval.moreWaiting', { count: queueSize - 1 })}</span>}
      </p>

      {options.length > 0 ? (
        <div className="mt-3 flex flex-col gap-1.5">
          {options.map((option, index) => (
            <button
              key={option}
              type="button"
              disabled={submitting}
              onClick={() => void send(option)}
              className="flex cursor-pointer items-center gap-3 rounded-lg border bg-muted/40 px-3 py-2 text-left text-sm outline-none transition-colors hover:bg-muted focus-visible:border-primary/60 disabled:opacity-50"
            >
              <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border bg-background font-mono text-[11px] font-medium text-muted-foreground">
                {index + 1}
              </span>
              {option}
            </button>
          ))}
        </div>
      ) : (
        <form
          className="mt-3 space-y-1.5"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void send(inputRef.current?.value ?? '');
          }}
        >
          <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
            {t('agents.exploration.question.answerLabel')}
          </label>
          <div className="flex items-center gap-2">
            {/* Uncontrolled: a sensitive answer is never copied into React state */}
            <Input
              id={inputId}
              ref={inputRef}
              type={question.sensitive ? 'password' : 'text'}
              // new-password keeps password managers from offering to save it
              autoComplete={question.sensitive ? 'new-password' : 'off'}
              spellCheck={false}
              autoCapitalize="off"
              maxLength={ANSWER_MAX_LENGTH}
              disabled={submitting}
              data-1p-ignore={question.sensitive || undefined}
              data-lpignore={question.sensitive || undefined}
            />
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="animate-spin" /> : null}
              {t('agents.exploration.question.submit')}
            </Button>
          </div>
          {question.sensitive && (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <KeyRound className="size-3.5 shrink-0" aria-hidden />
              {t('agents.exploration.question.sensitiveHint')}
            </p>
          )}
        </form>
      )}

      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

import { toast } from 'sonner';

/** Response code the API sends on a sensitive route needing a password check. */
export const PASSWORD_CONFIRMATION_REQUIRED_CODE =
  'PASSWORD_CONFIRMATION_REQUIRED';

const CANCELLED = Symbol('passwordConfirmationCancelled');
// Rejected promises report to their mutation handlers within microtasks (and a
// better-auth body parse shortly after), so a short window hides only those.
const CANCEL_TOAST_SUPPRESSION_MS = 500;

let toastSuppressed = false;
const originalToastError = toast.error.bind(toast);
// Error toasts fired while a cancelled prompt settles are dropped: a user who
// cancels the prompt should not see a failure message for the request they
// cancelled. Other toasts keep working.
toast.error = ((...args: Parameters<typeof toast.error>) => {
  if (toastSuppressed) return '';
  return originalToastError(...args);
}) as typeof toast.error;

/** Drops error toasts raised while cancelled requests settle. */
export function suppressPasswordConfirmationErrorToasts(): void {
  toastSuppressed = true;
  setTimeout(() => {
    toastSuppressed = false;
  }, CANCEL_TOAST_SUPPRESSION_MS);
}

/** Marks a rejected request as cancelled by the user (no failure message). */
export function markPasswordConfirmationCancelled<T>(error: T): T {
  if (error && typeof error === 'object') {
    (error as Record<symbol, boolean>)[CANCELLED] = true;
  }
  suppressPasswordConfirmationErrorToasts();
  return error;
}

/** True when a request was rejected because the user cancelled the prompt. */
export function isPasswordConfirmationCancelled(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    Boolean((error as Record<symbol, unknown>)[CANCELLED])
  );
}

/** True when an HTTP response carries the shared confirmation-required code. */
export function hasPasswordConfirmationCode(body: unknown): boolean {
  return (
    !!body &&
    typeof body === 'object' &&
    (body as { code?: unknown }).code === PASSWORD_CONFIRMATION_REQUIRED_CODE
  );
}

export type PasswordConfirmationSnapshot = { open: boolean };

let open = false;
let pending: Promise<boolean> | null = null;
let resolvePending: ((confirmed: boolean) => void) | null = null;
let snapshot: PasswordConfirmationSnapshot = { open: false };
const listeners = new Set<() => void>();

/** Notifies subscribers whenever the shared prompt opens or closes. */
function emit(): void {
  snapshot = { open };
  for (const listener of listeners) listener();
}

/** Subscribes a component to the shared prompt state. */
export function subscribePasswordConfirmation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Current prompt state for `useSyncExternalStore`. */
export function getPasswordConfirmationSnapshot(): PasswordConfirmationSnapshot {
  return snapshot;
}

/**
 * Opens the shared password prompt, or joins the one already open. Concurrent
 * sensitive requests (e.g. a bulk delete) await the same answer.
 */
export function requestPasswordConfirmation(): Promise<boolean> {
  if (pending) return pending;
  pending = new Promise<boolean>((resolve) => {
    resolvePending = resolve;
  });
  open = true;
  emit();
  return pending;
}

/** Resolves the open prompt with the user's answer and closes it. */
export function settlePasswordConfirmation(confirmed: boolean): void {
  const resolve = resolvePending;
  resolvePending = null;
  pending = null;
  open = false;
  emit();
  resolve?.(confirmed);
}

/** Cancel button / dialog dismissal: closes and rejects awaiting requests quietly. */
export function cancelPasswordConfirmation(): void {
  suppressPasswordConfirmationErrorToasts();
  settlePasswordConfirmation(false);
}

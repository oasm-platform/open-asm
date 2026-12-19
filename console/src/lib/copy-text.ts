/**
 * Puts text on the clipboard and says whether it worked.
 *
 * The async Clipboard API only exists in a secure context (HTTPS or
 * localhost); on plain http:// with a host name or an IP it is undefined. For
 * that case, and when it refuses, fall back to a hidden textarea and the old
 * `execCommand('copy')`, which browsers still support and which works over
 * http. Never throws.
 */
export async function copyText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // refused (permissions policy, focus): try the fallback below
    }
  }
  return copyWithSelection(value);
}

function copyWithSelection(value: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }

  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = document.getSelection();
  const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

  const textarea = document.createElement('textarea');
  textarea.value = value;
  // Out of sight and out of the layout; read-only so a phone does not open its keyboard
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    // The text (it can be an API key) must not stay in the page
    document.body.removeChild(textarea);
    if (selection) {
      selection.removeAllRanges();
      if (previousRange) selection.addRange(previousRange);
    }
    previouslyFocused?.focus();
  }
}

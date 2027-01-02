/**
 * Copy text to the clipboard without falsely reporting success.
 * Uses the async Clipboard API only in secure contexts and checks the
 * exact boolean return value of `document.execCommand("copy")` on fallback.
 */
export async function copyTextSafely(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function" &&
    (typeof window === "undefined" || window.isSecureContext !== false)
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (for example, permission denied).
    }
  }

  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  try {
    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    if (typeof textarea.setSelectionRange === "function") {
      textarea.setSelectionRange(0, textarea.value.length);
    }
    return typeof document.execCommand === "function" && document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (activeEl?.isConnected) {
      try {
        activeEl.focus({ preventScroll: true });
      } catch {
        /* ignore focus restoration errors */
      }
    }
  }
}

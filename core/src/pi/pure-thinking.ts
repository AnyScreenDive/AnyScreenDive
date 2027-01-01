/**
 * Pure thinking-segment accumulation helpers.
 * Distinct reasoning blocks are separated by a blank line so persisted/streamed
 * `thinkingText` never glues separate blocks together mid-sentence.
 */

export function thinkingBlockSeparator(prev: string, delta: string): string {
  if (!prev || !delta) return "";
  let trailingNewlines = 0;
  for (let i = prev.length - 1; i >= 0 && prev[i] === "\n"; i--) trailingNewlines += 1;
  let leadingNewlines = 0;
  for (let i = 0; i < delta.length && delta[i] === "\n"; i++) leadingNewlines += 1;
  return "\n".repeat(Math.max(0, 2 - trailingNewlines - leadingNewlines));
}

export function appendThinkingDelta(
  prev: string,
  delta: string,
  opts: { readonly newBlock?: boolean } = {},
): string {
  if (!delta) return prev;
  if (!prev) return delta;
  if (!opts.newBlock) return prev + delta;
  return prev + thinkingBlockSeparator(prev, delta) + delta;
}

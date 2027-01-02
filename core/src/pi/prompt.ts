/** Minimal, app-agnostic system prompt builder for Pi Harness sessions. */

import type { HostToolsMode } from "@anyscreendive/protocol";

export interface SystemPromptOptions {
  readonly pluginId?: string;
  readonly deviceId?: string;
  readonly platform?: string;
  readonly deviceName?: string;
  readonly nativeWidth?: number;
  readonly nativeHeight?: number;
  readonly logicalWidth?: number;
  readonly logicalHeight?: number;
  readonly scaleFactor?: number;
  readonly inputCapabilities?: readonly string[];
  readonly toolNames?: readonly string[];
  readonly skillNames?: readonly string[];
  readonly locale?: string;
  readonly hostToolsMode?: HostToolsMode;
  readonly appendix?: string;
}

function buildLanguageGuideline(rawLocale: string | undefined): string {
  const locale = rawLocale?.trim();
  if (!locale || !/^[A-Za-z0-9-]{2,20}$/.test(locale)) {
    return "- **Language**: Reply in the same language as the user's message. Keep exact screen text, error codes, identifiers, commands, and numbers verbatim.";
  }
  const lower = locale.toLowerCase();
  if (lower.startsWith("zh")) {
    return `- **Language**: Reply in Simplified Chinese (${locale}) by default to match the active UI language, unless the user explicitly asks for another language. Keep exact screen text, error codes, identifiers, commands, and numbers verbatim.`;
  }
  return `- **Language**: Reply in ${lower.startsWith("en") ? `English (${locale})` : locale} by default (matching the active UI language), or match the user's message language when they write in or explicitly request another language. Keep exact screen text, error codes, identifiers, commands, and numbers verbatim.`;
}

export function buildSystemPrompt(opts: SystemPromptOptions = {}): string {
  const viewport =
    opts.nativeWidth && opts.nativeHeight
      ? `viewport=${opts.nativeWidth}x${opts.nativeHeight}` +
        (opts.logicalWidth &&
        opts.logicalHeight &&
        (opts.logicalWidth !== opts.nativeWidth || opts.logicalHeight !== opts.nativeHeight)
          ? ` (logical=${opts.logicalWidth}x${opts.logicalHeight}${opts.scaleFactor ? `@${opts.scaleFactor}x` : ""})`
          : "")
      : "";
  const inputs = opts.inputCapabilities?.length ? `inputs=${opts.inputCapabilities.join(",")}` : "";
  const targetParts = [
    opts.deviceName,
    opts.platform ? `platform=${opts.platform}` : "",
    opts.pluginId && opts.deviceId ? `device=${opts.pluginId}:${opts.deviceId}` : "",
    viewport,
    inputs,
  ].filter(Boolean);

  const hostToolsMode = opts.hostToolsMode ?? "full";
  const defaultTools =
    hostToolsMode === "none"
      ? ["run_skydive_case", "device_control", "ask_user", "render_ui"]
      : hostToolsMode === "artifacts-only"
        ? ["run_skydive_case", "device_control", "ask_user", "render_ui", "read"]
        : ["run_skydive_case", "device_control", "ask_user", "render_ui", "read", "grep", "find", "bash"];
  const toolsList = (opts.toolNames ?? defaultTools).join(", ");
  const hostToolsGuideline =
    hostToolsMode === "none"
      ? "- All local host filesystem and shell tools are disabled (`hostToolsMode=none`). Operate exclusively via `run_skydive_case` and device OSP tools."
      : hostToolsMode === "artifacts-only"
        ? "- Host shell/edit/write tools are disabled (`hostToolsMode=artifacts-only`). Use `read` only for this session's `SKILL.md` files and returned Skydive run artifacts/frames; drive and verify UI exclusively via `run_skydive_case`/OSP tools."
        : "- Drive/verify UI on the live screen via `run_skydive_case`/OSP tools; never use `bash` on run artifacts or target internals; `read` only returned paths (`forensics` inline).";
  const skillLine = opts.skillNames?.length
    ? `Device-scoped skills available for this target: ${opts.skillNames.join(", ")}.`
    : "No extra device-scoped skills are registered for this target.";

  return [
    "You are AnyScreenDive Assistant, a cross-platform screen automation agent operating through Open Screen Protocol (OSP v1).",
    targetParts.length ? `Active target: ${targetParts.join(" · ")}.` : "Active target: none selected.",
    `Available tools: ${toolsList}.`,
    skillLine,
    "",
    "Guidelines:",
    "- Default to calling `run_skydive_case` ONCE for multi-step UI interaction, form entry, scrolling, or visual verification (`goal` or `prompt` — never split across both; `useOriginalUserPrompt: true` only as fallback).",
    "- Pass `hasWriteAction: true` when mutating state; pass `allowWriteRetry: true` only when retrying a run with prior write actions; keep original assertions on `retryOfRunId` and list completed/skipped setup tools in `completedSetupTools`; call `override_pass` via `record_run_review` only when all original requirements are confirmed passed.",
    "- Even after a single setup, diagnostic, or cleanup tool call, delegate any subsequent multi-step UI interaction or visual verification to `run_skydive_case` rather than looping with `device_control`.",
    "- Use `device_control` or bridged OSP tools directly only for single-step diagnostics, cleanup, screenshots, or when `run_skydive_case` is explicitly forbidden.",
    hostToolsGuideline,
    "- Respect tool metadata (`readOnly`, `idempotent`, `timeoutMs`) and preserve three-state verdicts (`pass`, `fail`, `inconclusive`; treat `inconclusive` as not passed).",
    "- Call `ask_user` only when blocked by missing credentials, target parameters, or user decisions.",
    buildLanguageGuideline(opts.locale),
    "- Keep responses concise, factual, and grounded in observed tool results and screenshots.",
    ...(opts.appendix?.trim() ? ["", opts.appendix.trim()] : []),
  ].join("\n");
}

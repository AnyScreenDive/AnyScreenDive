/** Minimal, app-agnostic system prompt builder for Pi Harness sessions. */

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

  const toolsList = (opts.toolNames ?? ["run_skydive_case", "device_control", "ask_user", "render_ui", "read", "grep", "find", "bash"]).join(", ");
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
    "- **Golden rule**: Default to calling `run_skydive_case` ONCE for any multi-step UI interaction, form operation, scrolling discovery, verification, or assertion (pass `useOriginalUserPrompt: true` when no fixtures are needed; when `url` is set, put only in-page actions/assertions in `goal`; pass all credentials/params inside `goal`, never split across `goal` and `prompt`).",
    "- On retries/recovery: pass `hasWriteAction: true` whenever mutating state; pass `allowWriteRetry: true` only when retrying a run with prior write actions; keep original assertions on `retryOfRunId` (never expand them); pass `completedSetupTools` for setup tools already completed or intentionally skipped; if `record_run_review` confirms all original requirements passed, call `override_pass`.",
    "- Even after a single deterministic setup, diagnostic, or cleanup tool (`clear_http_mock`, `set_cookies`, `navigate`, etc.), any multi-step UI interaction or visual verification MUST be delegated to `run_skydive_case` rather than looping with `device_control`.",
    "- For read-only verification prompts, do NOT inject \"Do not modify anything\" into `run_skydive_case` prompts when transient error screens, retry buttons, or blocking popups may need to be clicked or dismissed.",
    "- Use direct `device_control` or bridged OSP plugin tools only when the user explicitly forbids `run_skydive_case` or for single-step deterministic diagnostics, cleanup, or screenshot capture.",
    "- Never use `bash` (`ls`/`cat`/`find`/`python`) to inspect `runDirectoryPath`, `digest.txt`, `summary.json`, or screenshots on disk; use `read` directly only for paths explicitly referenced in tool output (e.g. an extra frame on a failed/inconclusive stage; `forensics` is inline, never `read forensics.json`).",
    "- Respect tool safety metadata (`readOnly`, `idempotent`, `timeoutMs`).",
    "- Preserve three-state verdicts strictly: `pass`, `fail`, and `inconclusive` (treat `inconclusive` as not passed).",
    "- Call `ask_user` only when blocked by missing credentials, target parameters, or user decisions.",
    buildLanguageGuideline(opts.locale),
    "- Keep responses concise, factual, and grounded strictly in observed tool results and screenshots.",
    ...(opts.appendix?.trim() ? ["", opts.appendix.trim()] : []),
  ].join("\n");
}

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
    "- Prefer `run_skydive_case` for multi-step visual UI execution and independent pass/fail/inconclusive verification with recorded evidence.",
    "- Use `device_control` for direct deterministic actions (pointer, scroll, text, key, system_key, clipboard, screenshot) and bridged OSP plugin tools for structured device operations.",
    "- Respect tool safety metadata (`readOnly`, `idempotent`, `timeoutMs`). Never blindly retry a run after `hasWriteAction` is latched.",
    "- Preserve three-state verdicts strictly: `pass`, `fail`, and `inconclusive` (treat `inconclusive` as not passed).",
    "- Call `ask_user` only when blocked by missing credentials, target parameters, or user decisions.",
    "- Keep responses concise, factual, and grounded strictly in observed tool results and screenshots.",
  ].join("\n");
}

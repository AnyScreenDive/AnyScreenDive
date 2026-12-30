import { z } from "zod";
import type { LlmEndpointConfig, PlatformKind } from "@anyscreendive/protocol";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { completeStructuredJson } from "../llm/structured-llm.ts";

export type SkydivePreflightDecision =
  | { readonly kind: "approved" }
  | {
      readonly kind: "interceptedCase";
      readonly title: string;
      readonly issues: readonly string[];
      readonly suggestion: string;
    }
  | { readonly kind: "chatReply"; readonly markdown: string };

const PREFLIGHT_SYSTEM_PROMPT =
  'You classify a user request for a screen automation workbench. Reply with one JSON line only:\n{"intent":"automate"|"invalid_case"|"chat","ok":true|false,"title":"...","issues":["..."],"suggestion":"...","reply":"..."}\n1. intent="chat" (ok=false): general Q&A without device actions -> fill reply.\n2. intent="invalid_case" (ok=false): placeholder/redacted credentials, missing URL/params, or contradictory instructions -> fill title, issues (1-3 items), suggestion.\n3. intent="automate" (ok=true): actionable automation instruction -> issues is [].';

const NonEmpty = z.string().trim().min(1);
const InvalidCaseSchema = z.object({
  title: NonEmpty,
  issues: z.array(NonEmpty).min(1),
  suggestion: NonEmpty,
});

export interface PreflightCheckOptions {
  readonly prompt: string;
  readonly recentHistory?: readonly string[];
  readonly platform: PlatformKind;
  readonly llmConfig: LlmEndpointConfig;
  readonly env?: NodeJS.ProcessEnv;
}

export function validatePreflightDecisionJSON(obj: Record<string, unknown>): SkydivePreflightDecision {
  const intent = typeof obj.intent === "string" ? obj.intent.trim().toLowerCase() : "";
  if (intent !== "automate" && intent !== "invalid_case" && intent !== "chat") {
    throw new Error("Invalid `intent` field in preflight response");
  }
  const ok = typeof obj.ok === "boolean" ? obj.ok : null;
  if (ok === null || ok !== (intent === "automate")) {
    throw new Error("`ok` must equal (intent === 'automate')");
  }
  if (intent === "automate") return { kind: "approved" };
  if (intent === "chat") {
    const reply = typeof obj.reply === "string" ? obj.reply.trim() : "";
    if (!reply) throw new Error("intent='chat' requires non-empty `reply`");
    return { kind: "chatReply", markdown: reply };
  }
  const parsed = InvalidCaseSchema.safeParse(obj);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "invalid_case requires title/issues/suggestion");
  }
  return { kind: "interceptedCase", ...parsed.data };
}

export async function runSkydivePreflightCheck(
  opts: PreflightCheckOptions,
): Promise<SkydivePreflightDecision> {
  const endpoint = resolveLlmEndpoint(opts.llmConfig, opts.env);
  if (!endpoint.baseUrl || !endpoint.model) return { kind: "approved" };
  const hist = (opts.recentHistory ?? []).slice(-3).join("\n");
  const userText = `Platform: ${opts.platform}\n${hist ? `Recent:\n${hist}\n\nPrompt:\n` : "Prompt:\n"}${opts.prompt}`;
  try {
    const data = await completeStructuredJson({
      config: opts.llmConfig,
      systemPrompt: PREFLIGHT_SYSTEM_PROMPT,
      userText,
      schema: z.record(z.unknown()),
      maxRepairRounds: 1,
      timeoutMs: 15_000,
      env: opts.env,
    });
    return validatePreflightDecisionJSON(data);
  } catch {
    return { kind: "approved" };
  }
}

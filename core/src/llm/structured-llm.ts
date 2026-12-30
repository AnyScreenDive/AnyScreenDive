import pRetry, { AbortError } from "p-retry";
import type { z } from "zod";
import type { LlmEndpointConfig } from "@anyscreendive/protocol";
import { resolveLlmEndpoint } from "./registry.ts";
import { createSessionFetch } from "./stream-fetch.ts";

export interface StructuredJsonRequest<T> {
  config: LlmEndpointConfig;
  systemPrompt: string;
  userText: string;
  schema: z.ZodType<T>;
  maxRepairRounds?: number;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new SyntaxError("Model output did not contain a valid JSON object");
  }
}

function readAssistantText(provider: LlmEndpointConfig["provider"], body: Record<string, unknown>): string {
  if (provider === "anthropic") {
    const content = Array.isArray(body.content) ? body.content : [];
    const textBlock = content.find(
      (b): b is { type: string; text: string } =>
        typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string",
    );
    return textBlock?.text?.trim() ?? "";
  }
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  return typeof first?.message?.content === "string" ? first.message.content.trim() : "";
}

export async function completeStructuredJson<T>(req: StructuredJsonRequest<T>): Promise<T> {
  const resolved = resolveLlmEndpoint(req.config, req.env);
  const maxRepairRounds = Math.max(0, req.maxRepairRounds ?? 2);
  const timeoutMs = req.timeoutMs ?? 60_000;
  await using session = createSessionFetch({
    headersTimeoutMs: timeoutMs,
    bodyTimeoutMs: timeoutMs,
  });

  let lastRaw = "";
  let lastError = "";

  for (let round = 0; round <= maxRepairRounds; round += 1) {
    const messages: Array<{ role: string; content: string }> = [
      { role: "user", content: req.userText },
      ...(round > 0
        ? [
            { role: "assistant", content: lastRaw.slice(0, 8000) || "(empty)" },
            {
              role: "user",
              content: `Previous JSON failed validation (attempt ${round}/${maxRepairRounds}): ${lastError}. Reply with a single valid JSON object only.`,
            },
          ]
        : []),
    ];

    const body =
      resolved.provider === "anthropic"
        ? {
            model: resolved.model,
            system: req.systemPrompt,
            max_tokens: req.maxTokens ?? 4096,
            messages,
          }
        : {
            model: resolved.model,
            messages: [{ role: "system", content: req.systemPrompt }, ...messages],
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
            ...(resolved.statefulKvCache ? { cache_prompt: true } : {}),
          };

    const jsonText = await pRetry(
      async () => {
        const signal = req.signal
          ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs);
        const resp = await session.fetch(resolved.endpointUrl, {
          method: "POST",
          headers: resolved.headers,
          body: JSON.stringify(body),
          signal,
        });
        const text = await resp.text();
        if (resp.status === 429 || resp.status >= 500) {
          throw new Error(`LLM HTTP ${resp.status}: ${text.slice(0, 200)}`);
        }
        if (!resp.ok) {
          throw new AbortError(`LLM HTTP ${resp.status}: ${text.slice(0, 240)}`);
        }
        return text;
      },
      {
        retries: 2,
        minTimeout: 500,
        maxTimeout: 4_000,
        signal: req.signal,
      },
    );

    const parsedBody = JSON.parse(jsonText) as Record<string, unknown>;
    lastRaw = readAssistantText(resolved.provider, parsedBody);
    try {
      const candidate = extractJsonObject(lastRaw);
      const checked = req.schema.safeParse(candidate);
      if (checked.success) return checked.data;
      lastError = checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(`Structured JSON repair exhausted after ${maxRepairRounds} round(s): ${lastError}`);
}

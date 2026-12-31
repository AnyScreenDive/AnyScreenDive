import type { LlmModelConfigDTO } from "./types.ts";

export const canUseLlm = (llm?: LlmModelConfigDTO): boolean =>
  Boolean(llm?.default?.hasApiKey || llm?.hasApiKey || llm?.default?.keyOptional || llm?.keyOptional ||
    (llm?.default?.provider ?? llm?.provider) === "ollama");

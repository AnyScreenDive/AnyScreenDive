import type { LlmModelConfigDTO } from "./types.ts";

export const canUseLlm = (llm?: LlmModelConfigDTO): boolean => {
  if (!llm) return false;
  if (typeof llm.configured === "boolean") return llm.configured;
  return Boolean(
    llm.default?.hasApiKey ||
      llm.hasApiKey ||
      llm.pi?.hasApiKey ||
      llm.default?.keyOptional ||
      llm.keyOptional ||
      (llm.default?.provider ?? llm.provider) === "ollama",
  );
};

import type { z } from "zod";
import { zodToJsonSchema as rawZodToJsonSchema } from "zod-to-json-schema";

export type ZodJsonSchema = Record<string, unknown>;

/**
 * Derives a plain JSON Schema Draft-07 object from a Zod v3 schema without `$schema`
 * or `additionalProperties: false` boilerplate (compatible with OSP v1 forward parsing).
 */
export function toJsonSchema(schema: z.ZodTypeAny): ZodJsonSchema {
  const out = rawZodToJsonSchema(schema, {
    target: "jsonSchema7",
    $refStrategy: "none",
    removeAdditionalStrategy: "passthrough",
  }) as Record<string, unknown>;
  delete out.$schema;
  delete out.additionalProperties;
  return out;
}

export { rawZodToJsonSchema as zodToJsonSchema };

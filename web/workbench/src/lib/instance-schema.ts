import {
  InstanceConfigSchema,
  validateInstanceConfig,
  type InstanceConfig,
  type InstanceConfigFormat,
  type InstanceConfigProperty,
} from "@anyscreendive/protocol/osp";

export type { InstanceConfig, InstanceConfigFormat, InstanceConfigProperty };

export interface ParsedInstanceField {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly type: "string" | "number" | "boolean";
  readonly required: boolean;
  readonly defaultValue?: string | number | boolean;
  readonly enumValues?: ReadonlyArray<string | number | boolean>;
  readonly format?: InstanceConfigFormat;
  readonly envAlternative?: string;
  readonly placeholder?: string;
}

export type InstanceDraftValues = Record<string, string | boolean>;
export type InstanceEnvMode = Record<string, boolean>;

export function parseInstanceSchema(raw: unknown): InstanceConfig | null {
  const res = InstanceConfigSchema.safeParse(raw);
  if (!res.success) return null;
  return Object.keys(res.data.properties).length > 0 ? res.data : null;
}

export function isSupportedInstanceSchema(raw: unknown): raw is InstanceConfig {
  return parseInstanceSchema(raw) !== null;
}

export function parseInstanceSchemaFields(schema: InstanceConfig): ParsedInstanceField[] {
  const requiredSet = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([key, prop]) => ({
    key,
    label: prop.title?.trim() || key,
    description: prop.description,
    type: prop.type,
    required: requiredSet.has(key),
    defaultValue: prop.default,
    enumValues: prop.enum && prop.enum.length > 0 ? prop.enum : undefined,
    format: prop.type === "string" ? prop.format : undefined,
    envAlternative: prop.type === "string" ? prop["x-envAlternative"] : undefined,
    placeholder: prop.type === "string" ? prop.placeholder : undefined,
  }));
}

export function createInitialDraft(fields: readonly ParsedInstanceField[]): InstanceDraftValues {
  const values: InstanceDraftValues = {};
  for (const field of fields) {
    if (field.type === "boolean") {
      values[field.key] = Boolean(field.defaultValue ?? false);
    } else if (field.defaultValue !== undefined) {
      values[field.key] = String(field.defaultValue);
    } else if (field.enumValues && field.required && field.enumValues.length > 0) {
      values[field.key] = String(field.enumValues[0]);
    } else {
      values[field.key] = "";
    }
    if (field.envAlternative) {
      values[field.envAlternative] = "";
    }
  }
  return values;
}

export interface BuildPayloadResult {
  readonly ok: boolean;
  readonly payload: Record<string, unknown>;
  readonly fieldErrors: Record<string, string>;
}

export function validateAndBuildInstancePayload(
  schema: InstanceConfig,
  fields: readonly ParsedInstanceField[],
  values: InstanceDraftValues,
  envModes: InstanceEnvMode = {},
): BuildPayloadResult {
  const candidate: Record<string, unknown> = {};
  const localErrors: Record<string, string> = {};

  for (const field of fields) {
    const useEnv = Boolean(field.envAlternative && envModes[field.key]);
    if (useEnv && field.envAlternative) {
      const envName = String(values[field.envAlternative] ?? "").trim();
      if (!envName) {
        if (field.required) localErrors[field.key] = "Environment variable name is required";
        continue;
      }
      candidate[field.envAlternative] = envName;
      continue;
    }

    if (field.type === "boolean") {
      candidate[field.key] = Boolean(values[field.key]);
      continue;
    }

    const raw = String(values[field.key] ?? "");
    const valueText = field.format === "secret" ? raw : raw.trim();
    if (!valueText) continue;

    if (field.type === "number") {
      const parsed = Number(valueText);
      if (!Number.isFinite(parsed)) {
        localErrors[field.key] = "Expected finite number";
        continue;
      }
      candidate[field.key] = parsed;
      continue;
    }

    candidate[field.key] = valueText;
  }

  const check = validateInstanceConfig(schema, candidate);
  if (!check.ok) {
    const merged: Record<string, string> = { ...localErrors };
    for (const [k, msg] of Object.entries(check.fieldErrors)) {
      const owner = fields.find((f) => f.envAlternative === k)?.key ?? k;
      merged[owner] = msg;
    }
    return { ok: false, payload: {}, fieldErrors: merged };
  }
  if (Object.keys(localErrors).length > 0) {
    return { ok: false, payload: {}, fieldErrors: localErrors };
  }
  return { ok: true, payload: check.value, fieldErrors: {} };
}

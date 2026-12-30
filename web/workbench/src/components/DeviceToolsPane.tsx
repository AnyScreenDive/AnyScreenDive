import { useCallback, useEffect, useState } from "react";
import { Code2, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import type {
  DeviceItemDTO,
  ToolInvocationResultDTO,
  ToolSpecDTO,
  ToolkitDTO,
} from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { MacSwitch } from "./ui/MacPrimitives.tsx";

interface ParamFieldDescriptor {
  readonly name: string;
  readonly kind: "string" | "number" | "boolean" | "json";
  readonly required: boolean;
  readonly description?: string;
}

function humanizeFieldName(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
}

function buildFieldPlaceholder(
  field: ParamFieldDescriptor,
  t: (key: string, optionsOrDefault: string | Record<string, unknown>) => string,
): string {
  const desc = field.description?.replace(/\s+/g, " ").trim();
  if (desc && desc.length <= 64) return desc;
  const label = humanizeFieldName(field.name);
  if (field.kind === "number") {
    return t("tools.placeholderNumber", { field: label, defaultValue: `Enter ${label}…` });
  }
  if (field.kind === "json") {
    return t("tools.placeholderJson", { defaultValue: `{"key": "value"}` });
  }
  if (/url|uri|href/i.test(field.name)) return "https://example.org";
  return t("tools.placeholderField", { field: label, defaultValue: `Enter ${label}…` });
}

function parseParamFields(params: Readonly<Record<string, unknown>> | undefined): ParamFieldDescriptor[] {
  if (!params || typeof params !== "object") return [];
  const properties =
    params.type === "object" && params.properties && typeof params.properties === "object"
      ? (params.properties as Record<string, unknown>)
      : params;
  const requiredSet = new Set(
    Array.isArray(params.required) ? params.required.map(String) : [],
  );

  return Object.entries(properties).map(([name, spec]) => {
    if (typeof spec === "string") {
      const trimmed = spec.trim();
      const optional = trimmed.endsWith("?");
      const base = optional ? trimmed.slice(0, -1).trim().toLowerCase() : trimmed.toLowerCase();
      const kind =
        base === "boolean" || base === "bool"
          ? "boolean"
          : base === "number" || base === "integer" || base === "int" || base === "float"
            ? "number"
            : base === "string"
              ? "string"
              : "json";
      return { name, kind, required: !optional };
    }
    if (spec && typeof spec === "object") {
      const obj = spec as Record<string, unknown>;
      const t = String(obj.type ?? "").toLowerCase();
      const kind =
        t === "boolean" ? "boolean" : t === "number" || t === "integer" ? "number" : t === "string" ? "string" : "json";
      const description = typeof obj.description === "string" ? obj.description : undefined;
      return { name, kind, required: requiredSet.has(name), description };
    }
    return { name, kind: "json", required: false };
  });
}

function ToolCard({
  device,
  toolkitId,
  tool,
  generation,
}: {
  readonly device: DeviceItemDTO;
  readonly toolkitId: string;
  readonly tool: ToolSpecDTO;
  readonly generation: number | null;
}) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const fields = parseParamFields(tool.params);
  const [rawJsonMode, setRawJsonMode] = useState(false);
  const [fieldValues, setFieldValues] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [rawJson, setRawJson] = useState("{}");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ToolInvocationResultDTO | null>(null);

  const buildArgs = (): Record<string, unknown> | null => {
    if (rawJsonMode) {
      try {
        const obj = JSON.parse(rawJson.trim() || "{}");
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          addToast("error", t("tools.invalidJson", "Arguments must be a JSON object"));
          return null;
        }
        return obj as Record<string, unknown>;
      } catch {
        addToast("error", t("tools.invalidJson", "Invalid JSON arguments"));
        return null;
      }
    }
    const out: Record<string, unknown> = {};
    const nextErrs: Record<string, string> = {};
    for (const field of fields) {
      const val = fieldValues[field.name];
      if (val === undefined || val === "") {
        if (field.required && field.kind !== "boolean") {
          nextErrs[field.name] = t("tools.requiredFieldError", "{{field}} is required", { field: field.name });
        }
        continue;
      }
      if (field.kind === "number") {
        const num = Number(val);
        if (!Number.isFinite(num)) {
          nextErrs[field.name] = t("tools.invalidNumber", "{{field}}: expected a valid number", { field: field.name });
          continue;
        }
        out[field.name] = num;
      } else if (field.kind === "boolean") {
        out[field.name] = Boolean(val);
      } else if (field.kind === "json") {
        try {
          out[field.name] = JSON.parse(String(val));
        } catch {
          nextErrs[field.name] = t("tools.invalidFieldJson", "{{field}}: invalid JSON", { field: field.name });
        }
      } else {
        out[field.name] = String(val);
      }
    }
    setFieldErrors(nextErrs);
    const firstErr = Object.values(nextErrs)[0];
    if (firstErr) {
      addToast("error", firstErr);
      return null;
    }
    return out;
  };

  const handleRun = async () => {
    const args = buildArgs();
    if (!args) return;
    setRunning(true);
    try {
      const res = await coreApi.invokeDeviceTool(
        device.pluginId,
        device.id,
        toolkitId,
        tool.name,
        args,
        generation ?? undefined,
      );
      setResult(res);
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("tools.failed", "Tool invocation failed"));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="p-3.5 border-b-[0.5px] border-wb-sep last:border-b-0 flex flex-col gap-2.5">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="min-w-0">
          <div className="text-[12.5px] font-semibold wb-mono tracking-[-0.01em] text-wb-text">
            {tool.name}
          </div>
          <div className="mt-0.5 text-[11.5px] leading-snug text-wb-muted">{tool.description}</div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <span className={`wb-badge ${tool.readOnly ? "is-green" : "is-orange"}`}>
            {tool.readOnly ? t("tools.readOnly", "Read-only") : t("tools.mutating", "Mutating")}
          </span>
          {tool.idempotent && (
            <span className="wb-badge is-accent">{t("tools.idempotent", "Idempotent")}</span>
          )}
          {tool.timeoutMs !== undefined && (
            <span className="wb-badge is-neutral wb-tabular">
              {t("tools.timeoutLabel", "{{ms}}ms", { ms: tool.timeoutMs })}
            </span>
          )}
        </div>
      </div>

      {fields.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-end">
            <button
              type="button"
              className={`appearance-none inline-flex items-center gap-1 px-2 py-0.5 rounded-full border-[0.5px] text-[10.5px] font-medium cursor-pointer transition-[background-color,color,transform] duration-150 active:scale-[0.96] ${
                rawJsonMode
                  ? "bg-wb-accent-soft border-wb-accent/35 text-wb-accent-text"
                  : "bg-wb-subtle border-wb-sep text-wb-muted hover:text-wb-text"
              }`}
              onClick={() => setRawJsonMode((v) => !v)}
            >
              <Code2 size={11} />
              <span>{rawJsonMode ? t("tools.formMode", "Form") : t("tools.jsonMode", "JSON")}</span>
            </button>
          </div>

          {rawJsonMode ? (
            <textarea
              className="wb-textarea wb-mono text-[11px] min-h-[64px]"
              aria-label={t("tools.argsJsonLabel", "Arguments JSON")}
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
            />
          ) : (
            <div className="flex flex-col gap-2">
              {fields.map((field) => {
                const value = fieldValues[field.name];
                if (field.kind === "boolean") {
                  return (
                    <div
                      key={field.name}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] bg-wb-subtle border-[0.5px] border-wb-sep"
                    >
                      <span className="text-[11.5px] font-medium wb-mono text-wb-text">
                        {field.name}
                        {field.required && <span className="text-wb-red ml-0.5">*</span>}
                      </span>
                      <MacSwitch
                        checked={Boolean(value)}
                        onCheckedChange={(checked) =>
                          setFieldValues((prev) => ({ ...prev, [field.name]: checked }))
                        }
                        ariaLabel={field.name}
                      />
                    </div>
                  );
                }
                if (field.kind === "json") {
                  return (
                    <label key={field.name} className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium wb-mono text-wb-muted">
                        {field.name}
                        {field.required && <span className="text-wb-red ml-0.5">*</span>}
                      </span>
                      <textarea
                        className="wb-textarea wb-mono text-[11px] min-h-[48px]"
                        placeholder={buildFieldPlaceholder(field, (k, o) => (typeof o === "string" ? t(k, o) : t(k, o)))}
                        value={typeof value === "string" ? value : ""}
                        onChange={(e) =>
                          setFieldValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                        }
                      />
                    </label>
                  );
                }
                return (
                  <label key={field.name} className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium wb-mono text-wb-muted">
                      {field.name}
                      {field.required && <span className="text-wb-red ml-0.5">*</span>}
                    </span>
                    <input
                      type={field.kind === "number" ? "number" : "text"}
                      aria-invalid={Boolean(fieldErrors[field.name])}
                      className={`h-[30px] px-2.5 rounded-[8px] border-[0.5px] bg-wb-input text-[12px] text-wb-text outline-none focus:ring-2 wb-mono ${
                        fieldErrors[field.name]
                          ? "border-wb-red focus:border-wb-red focus:ring-wb-red/20"
                          : "border-wb-sep focus:border-wb-accent focus:ring-wb-accent/20"
                      }`}
                      placeholder={buildFieldPlaceholder(field, (k, o) => (typeof o === "string" ? t(k, o) : t(k, o)))}
                      value={value === undefined ? "" : String(value)}
                      onChange={(e) => {
                        setFieldValues((prev) => ({ ...prev, [field.name]: e.target.value }));
                        if (fieldErrors[field.name]) {
                          setFieldErrors((prev) => {
                            const next = { ...prev };
                            delete next[field.name];
                            return next;
                          });
                        }
                      }}
                    />
                    {fieldErrors[field.name] && (
                      <span className="text-[10.5px] text-wb-red font-medium">{fieldErrors[field.name]}</span>
                    )}
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="flex justify-end pt-0.5">
        <button
          type="button"
          className="wb-pill-btn is-compact is-primary active:scale-[0.97] transition-[transform,opacity,background-color] duration-150"
          disabled={running}
          onClick={() => void handleRun()}
        >
          <Play size={11} />
          <span>{running ? t("tools.running", "Running…") : t("tools.run", "Run")}</span>
        </button>
      </div>

      {result && (
        <div
          className={`rounded-[9px] border-[0.5px] overflow-hidden ${
            result.ok
              ? "border-wb-green/35 bg-wb-green-soft/40"
              : "border-wb-red/35 bg-wb-red-soft/45"
          }`}
        >
          <div className="px-2.5 py-1.5 flex items-center gap-2 text-[11px] font-semibold">
            <span className={`wb-badge ${result.ok ? "is-green" : "is-red"}`}>
              {result.ok ? t("tools.resultOk", "OK") : result.errorCode ?? t("tools.resultError", "Error")}
            </span>
            <span className="truncate text-wb-text">
              {result.summary ??
                result.error ??
                (result.ok ? t("tools.resultSucceeded", "Succeeded") : t("tools.resultFailed", "Failed"))}
            </span>
          </div>
          <pre className="m-0 px-2.5 py-2 border-t-[0.5px] border-wb-sep bg-wb-input/70 text-[10.5px] wb-mono overflow-x-auto max-h-[180px] whitespace-pre-wrap break-words text-wb-text">
            {JSON.stringify(result, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

export function DeviceToolsPane({
  device,
  generation,
}: {
  readonly device: DeviceItemDTO;
  readonly generation: number | null;
}) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const [toolkits, setToolkits] = useState<ToolkitDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [clipboardText, setClipboardText] = useState("");

  const loadTools = useCallback(async () => {
    setLoading(true);
    try {
      const list = await coreApi.listDeviceTools(device.pluginId, device.id);
      setToolkits(list);
    } catch {
      setToolkits([]);
    } finally {
      setLoading(false);
    }
  }, [device.pluginId, device.id]);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  const handleClipboard = async (paste: boolean) => {
    if (!clipboardText) return;
    try {
      await coreApi.sendDeviceInput(
        device.pluginId,
        device.id,
        [{ type: "clipboard", text: clipboardText, paste }],
        generation ?? undefined,
      );
      addToast("success", t("tools.clipboardSent", "Sent to device clipboard"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("tools.failed", "Clipboard failed"));
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-5 bg-wb-canvas wb-scroll-hidden">
      <section>
        <div className="wb-section-head mb-2">
          <h3 className="text-[13px] font-semibold tracking-[-0.01em] text-wb-text m-0">
            {t("tools.clipboardLabel", "Clipboard")}
          </h3>
        </div>
        <div
          className="wb-card p-3 flex flex-col gap-2.5"
          style={{
            boxShadow: "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-card)",
          }}
        >
          <textarea
            className="wb-textarea min-h-[60px] text-[12px]"
            placeholder={t("tools.clipboardPlaceholder", "Text to push to device clipboard…")}
            value={clipboardText}
            onChange={(e) => setClipboardText(e.target.value)}
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              className="wb-pill-btn is-compact active:scale-[0.97]"
              disabled={!clipboardText.trim()}
              onClick={() => void handleClipboard(false)}
            >
              {t("tools.clipboardSend", "Copy")}
            </button>
            <button
              type="button"
              className="wb-pill-btn is-compact is-primary active:scale-[0.97]"
              disabled={!clipboardText.trim()}
              onClick={() => void handleClipboard(true)}
            >
              {t("tools.clipboardPaste", "Paste")}
            </button>
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold tracking-[-0.01em] text-wb-text m-0">
            {t("tools.title", "Deterministic Tools")}
          </h3>
        </div>

        {loading ? (
          <div className="text-[12px] text-wb-muted py-4">{t("common.loading", "Loading…")}</div>
        ) : toolkits.length === 0 ? (
          <div className="wb-card px-4 py-6 text-center text-[12px] text-wb-muted">
            {t("tools.empty", "No tools registered for this device.")}
          </div>
        ) : (
          toolkits.map((tk) => (
            <div
              key={tk.toolkitId}
              className="wb-card overflow-hidden"
              style={{
                boxShadow: "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-card)",
              }}
            >
              <div className="px-3.5 py-2 border-b-[0.5px] border-wb-sep bg-wb-bar flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-semibold wb-mono text-wb-text">{tk.toolkitId}</span>
                <span className="text-[10.5px] text-wb-muted wb-tabular">{tk.tools.length}</span>
              </div>
              {tk.tools.map((tool) => (
                <ToolCard
                  key={`${tk.toolkitId}:${tool.name}`}
                  device={device}
                  toolkitId={tk.toolkitId}
                  tool={tool}
                  generation={generation}
                />
              ))}
            </div>
          ))
        )}
      </section>
    </div>
  );
}

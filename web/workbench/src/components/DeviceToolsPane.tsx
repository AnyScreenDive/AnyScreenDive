import { useCallback, useEffect, useState } from "react";
import { Play, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO, ToolInvocationResultDTO, ToolSpecDTO, ToolkitDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";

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
  const [argsMap, setArgsMap] = useState<Record<string, string>>({});
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<{ key: string; result: ToolInvocationResultDTO } | null>(null);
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

  const handleRun = async (toolkitId: string, tool: ToolSpecDTO) => {
    const key = `${toolkitId}:${tool.name}`;
    const raw = (argsMap[key] ?? "{}").trim() || "{}";
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        addToast("error", t("tools.invalidJson"));
        return;
      }
      parsed = obj as Record<string, unknown>;
    } catch {
      addToast("error", t("tools.invalidJson"));
      return;
    }

    setRunningKey(key);
    try {
      const result = await coreApi.invokeDeviceTool(
        device.pluginId,
        device.id,
        toolkitId,
        tool.name,
        parsed,
        generation ?? undefined,
      );
      setLastResult({ key, result });
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("tools.failed"));
    } finally {
      setRunningKey(null);
    }
  };

  const handleClipboard = async (paste: boolean) => {
    if (!clipboardText) return;
    try {
      await coreApi.sendDeviceInput(
        device.pluginId,
        device.id,
        [{ type: "clipboard", text: clipboardText, paste }],
        generation ?? undefined,
      );
      addToast("success", t("common.copied"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("tools.failed"));
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 flex flex-col gap-4 wb-scroll-hidden">
      <section>
        <div className="wb-section-head">
          <h3 className="wb-section-title">{t("tools.clipboardLabel")}</h3>
        </div>
        <div className="wb-card p-3 flex flex-col gap-2">
          <textarea
            className="wb-textarea min-h-[60px] text-[12px]"
            placeholder={t("tools.clipboardPlaceholder")}
            value={clipboardText}
            onChange={(e) => setClipboardText(e.target.value)}
          />
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="wb-pill-btn is-compact" disabled={!clipboardText} onClick={() => void handleClipboard(false)}>
              {t("tools.clipboardSend")}
            </button>
            <button type="button" className="wb-pill-btn is-compact is-primary" disabled={!clipboardText} onClick={() => void handleClipboard(true)}>
              {t("tools.clipboardPaste")}
            </button>
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="wb-section-head">
          <h3 className="wb-section-title">{t("tools.title")}</h3>
          <button
            type="button"
            className="ml-auto wb-pill-btn is-icon-only !w-6 !h-6"
            onClick={() => void loadTools()}
            aria-label={t("common.refresh")}
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          </button>
        </div>

        {loading ? (
          <div className="text-[12px] text-wb-muted py-4">{t("common.loading")}</div>
        ) : toolkits.length === 0 ? (
          <div className="wb-card px-4 py-6 text-center text-[12px] text-wb-muted">{t("tools.empty")}</div>
        ) : (
          toolkits.map((tk) => (
            <div key={tk.toolkitId} className="wb-card">
              <div className="px-3.5 py-2 border-b-[0.5px] border-wb-sep bg-wb-bar text-[11.5px] font-semibold wb-mono text-wb-muted">
                {tk.toolkitId}
              </div>
              {tk.tools.map((tool) => {
                const key = `${tk.toolkitId}:${tool.name}`;
                const busy = runningKey === key;
                return (
                  <div key={key} className="p-3.5 border-b-[0.5px] border-wb-sep last:border-b-0 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-[12.5px] font-semibold wb-mono">{tool.name}</span>
                      <div className="flex items-center gap-1">
                        <span className={`wb-badge ${tool.readOnly ? "is-green" : "is-orange"}`}>
                          {tool.readOnly ? t("tools.readOnly") : t("tools.mutating")}
                        </span>
                        {tool.idempotent && <span className="wb-badge is-accent">{t("tools.idempotent")}</span>}
                        {tool.timeoutMs && (
                          <span className="wb-badge is-neutral wb-tabular">
                            {t("tools.timeoutLabel", { ms: tool.timeoutMs })}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="text-[11.5px] text-wb-muted">{tool.description}</div>
                    <textarea
                      className="wb-textarea wb-mono text-[11px] min-h-[50px]"
                      aria-label={t("tools.argsJsonLabel")}
                      placeholder={tool.params ? JSON.stringify(tool.params) : "{}"}
                      value={argsMap[key] ?? "{}"}
                      onChange={(e) => setArgsMap((prev) => ({ ...prev, [key]: e.target.value }))}
                    />
                    <div className="flex justify-end">
                      <button
                        type="button"
                        className="wb-pill-btn is-compact is-primary"
                        disabled={busy}
                        onClick={() => void handleRun(tk.toolkitId, tool)}
                      >
                        <Play size={11} />
                        <span>{busy ? t("tools.running") : t("tools.run")}</span>
                      </button>
                    </div>
                    {lastResult?.key === key && (
                      <pre className="m-0 p-2.5 rounded-lg bg-wb-input border-[0.5px] border-wb-sep text-[11px] wb-mono overflow-x-auto max-h-[180px] whitespace-pre-wrap break-words">
                        {JSON.stringify(lastResult.result, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </section>
    </div>
  );
}

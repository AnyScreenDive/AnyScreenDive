import { useCallback, useState } from "react";
import { ArrowLeft, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { PlatformBadge } from "./BrandLogo.tsx";
import { ChatPanel } from "./ChatPanel.tsx";
import { DeviceToolsPane } from "./DeviceToolsPane.tsx";
import { LiveViewportCanvas } from "./LiveViewportCanvas.tsx";
import { MacDialog, MacSegmentedControl, MacTooltip } from "./ui/MacPrimitives.tsx";

export function DeviceDetail({
  pluginId,
  deviceId,
}: {
  readonly pluginId: string;
  readonly deviceId: string;
}) {
  const { t } = useTranslation();
  const { devices, navigate, refreshDevicesAndPlugins, addToast } = useWorkbenchStore();
  const device = devices.find((d) => d.pluginId === pluginId && d.id === deviceId) ?? null;

  const [tab, setTab] = useState<"ai" | "tools">("ai");
  const [generation, setGeneration] = useState<number | null>(null);
  const [currentUrl, setCurrentUrl] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const handleGeneration = useCallback((gen: number, url?: string) => {
    setGeneration(gen);
    if (url !== undefined) setCurrentUrl(url);
  }, []);

  const handleRemove = async () => {
    if (!device || removing) return;
    setRemoving(true);
    try {
      await coreApi.deleteDeviceInstance(device.pluginId, device.id);
      await refreshDevicesAndPlugins();
      addToast("success", t("devices.removeSuccess"));
      setConfirmRemove(false);
      navigate({ page: "devices" });
    } catch (err) {
      if (err instanceof ApiError && err.errorCode) {
        addToast("error", t(`errors.${err.errorCode}`, { defaultValue: err.message }));
      } else {
        addToast("error", err instanceof Error ? err.message : t("devices.removeFailed"));
      }
    } finally {
      setRemoving(false);
    }
  };

  if (!device) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-wb-canvas p-6 text-center">
        <div className="text-[14px] font-semibold">{t("devices.stateOffline")}</div>
        <div className="text-[12px] text-wb-muted wb-mono">{pluginId}/{deviceId}</div>
        <button type="button" className="wb-pill-btn" onClick={() => navigate({ page: "devices" })}>
          <ArrowLeft size={13} />
          <span>{t("viewport.backToDevices")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-wb-canvas">
      <header className="h-[46px] px-3 flex items-center justify-between gap-2 shrink-0 border-b-[0.5px] border-wb-sep bg-wb-bar">
        <div className="flex items-center gap-2 min-w-0">
          <MacTooltip content={t("viewport.backToDevices")}>
            <button
              type="button"
              className="wb-pill-btn is-icon-only"
              onClick={() => navigate({ page: "devices" })}
              aria-label={t("viewport.backToDevices")}
            >
              <ArrowLeft size={13} />
            </button>
          </MacTooltip>
          <PlatformBadge platform={device.platform} />
          <div className="min-w-0">
            <div className="text-[13px] font-semibold truncate">{device.name}</div>
            <div className="text-[10.5px] text-wb-muted wb-mono truncate">
              {device.pluginId}/{device.id}
              {currentUrl ? ` · ${currentUrl}` : ""}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <MacSegmentedControl
            value={tab}
            onValueChange={setTab}
            ariaLabel={t("viewport.tabAutomation")}
            options={[
              { value: "ai", label: t("viewport.tabAutomation") },
              { value: "tools", label: t("viewport.tabTools") },
            ]}
          />
          {device.deletable === true && (
            <MacTooltip content={t("devices.deletableHint")}>
              <button
                type="button"
                className="wb-pill-btn is-icon-only is-danger"
                aria-label={t("common.remove")}
                onClick={() => setConfirmRemove(true)}
              >
                <Trash2 size={13} />
              </button>
            </MacTooltip>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 grid grid-cols-[minmax(320px,52%)_minmax(320px,1fr)] overflow-hidden">
        <div className="min-w-0 min-h-0 border-r-[0.5px] border-wb-sep flex flex-col">
          <LiveViewportCanvas
            device={device}
            generation={generation}
            onGeneration={handleGeneration}
          />
        </div>
        <div className="min-w-0 min-h-0 flex flex-col bg-wb-card overflow-hidden">
          {tab === "ai" ? (
            <ChatPanel device={device} />
          ) : (
            <DeviceToolsPane device={device} generation={generation} />
          )}
        </div>
      </div>

      <MacDialog
        open={confirmRemove}
        onOpenChange={(open) => {
          if (!open && !removing) setConfirmRemove(false);
        }}
        title={t("devices.confirmRemoveTitle")}
        closeAriaLabel={t("common.close")}
        maxWidth={420}
        footer={
          <>
            <button type="button" className="wb-pill-btn" disabled={removing} onClick={() => setConfirmRemove(false)}>
              {t("common.cancel")}
            </button>
            <button type="button" className="wb-pill-btn is-danger" disabled={removing} onClick={() => void handleRemove()}>
              {removing ? t("common.deleting") : t("common.remove")}
            </button>
          </>
        }
      >
        <p className="m-0 text-[12.5px] text-wb-muted leading-relaxed">
          {t("devices.confirmRemoveBody", {
            name: device.name,
            pluginId: device.pluginId,
            deviceId: device.id,
          })}
        </p>
      </MacDialog>
    </div>
  );
}

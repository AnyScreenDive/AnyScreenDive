import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ChatApp } from "../chat/index.ts";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import type { DeviceDetailSlotContext } from "../extensions/types.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import type { NavigationMeta } from "../workers/media-worker.ts";
import { BrowserStageCard } from "./BrowserStageCard.tsx";
import { DeviceDetailPaneLayout } from "./DeviceDetailPaneLayout.tsx";
import { DeviceDetailTopbar, formatCompactDeviceLabel, type DetailTab } from "./DeviceDetailTopbar.tsx";
import { DeviceToolsPane } from "./DeviceToolsPane.tsx";
import { DiveHUD, deriveDiveHUDState, type ChatRunHint } from "./DiveHUD.tsx";
import { LiveViewportCanvas } from "./LiveViewportCanvas.tsx";
import { MacDialog } from "./ui/MacPrimitives.tsx";
import { useDeviceBrowserActions } from "./useDeviceBrowserActions.ts";
import { useDeviceSessions } from "./useDeviceSessions.ts";
import { useDeviceSplitResize } from "./useDeviceSplitResize.ts";

export interface DeviceDetailSecondaryTab {
  readonly id: string;
  readonly label: ReactNode;
  readonly content: ReactNode;
}

export interface DeviceDetailRenderChatContext {
  sessionId: string | null;
  stopGenerationRef: RefObject<(() => void) | null>;
  skillInsertToken: { readonly id: number; readonly text: string } | null;
}

export interface DeviceDetailRenderViewportContext {
  generation: number | null;
  isAIActive: boolean;
  diveHUD?: ReactNode;
  onGeneration: (gen: number, url?: string) => void;
}

export interface DeviceDetailProps {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly initialSessionId?: string;
  readonly leftPaneSlot?: ReactNode;
  readonly topbarExtra?: ReactNode;
  readonly secondaryTab?: DeviceDetailSecondaryTab;
  readonly renderChat?: (ctx: DeviceDetailRenderChatContext) => ReactNode;
  readonly renderViewport?: (ctx: DeviceDetailRenderViewportContext) => ReactNode;
  readonly onRemoveDevice?: () => Promise<void>;
}

export function DeviceDetail({
  pluginId,
  deviceId,
  initialSessionId,
  leftPaneSlot,
  topbarExtra,
  secondaryTab,
  renderChat,
  renderViewport,
  onRemoveDevice,
}: DeviceDetailProps) {
  const { t } = useTranslation();
  const extension = useWorkbenchExtension();
  const {
    route,
    capabilities,
    plugins,
    devices,
    skills,
    settings,
    language,
    resolvedTheme,
    navigate,
    openAddDeviceModal,
    refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettingsAndStorage,
    addToast,
  } = useWorkbenchStore();
  const device = devices.find((d) => d.pluginId === pluginId && d.id === deviceId) ?? null;

  const normalizedPlatform = device?.platform.toLowerCase() ?? "";
  const defaultSplitRatio =
    device && (normalizedPlatform === "web" || normalizedPlatform === "desktop") ? 0.6 : 0.33;
  const split = useDeviceSplitResize(defaultSplitRatio);

  const [activeDetailTab, setActiveDetailTab] = useState<string>("ai");
  const [generation, setGeneration] = useState<number | null>(null);
  const [currentUrl, setCurrentUrl] = useState<string>(() =>
    typeof device?.meta?.currentUrl === "string" ? device.meta.currentUrl : "",
  );
  const [runStatus, setRunStatus] = useState<"idle" | "running" | "needs_input" | "error">("idle");
  const [chatRunHint, setChatRunHint] = useState<ChatRunHint | null>(null);
  const [runStartedAtMs, setRunStartedAtMs] = useState<number | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const stopGenerationRef = useRef<(() => void) | null>(null);

  const focusAiTab = useCallback(() => setActiveDetailTab("ai"), []);
  const sessions = useDeviceSessions({
    pluginId,
    deviceId,
    initialSessionId,
    onFocusAiTab: focusAiTab,
  });

  const browserActions = useDeviceBrowserActions({
    device,
    generation,
    currentUrl,
    setCurrentUrl,
    refreshDevicesAndPlugins,
    addToast,
    onRequestRemove: () => setConfirmRemove(true),
  });

  useEffect(() => {
    const metaUrl = typeof device?.meta?.currentUrl === "string" ? device.meta.currentUrl.trim() : "";
    if (!metaUrl) return;
    setCurrentUrl((prev) => (prev.trim() ? prev : metaUrl));
  }, [device?.meta?.currentUrl]);

  const handleGeneration = useCallback(
    (gen: number, url?: string, meta?: NavigationMeta) => {
      setGeneration(gen);
      if (url !== undefined) setCurrentUrl(url);
      if (meta?.navigationState) {
        browserActions.setNavState(meta);
        if (meta.navigationState !== "loading") browserActions.bumpNavSeq();
      } else if (url !== undefined) {
        browserActions.bumpNavSeq();
      }
    },
    [browserActions.setNavState, browserActions.bumpNavSeq],
  );

  const handleRunStatusChange = useCallback(
    (status: "idle" | "running" | "needs_input" | "error", info?: { startedAtMs?: number | null }) => {
      setRunStatus(status);
      const reportedStartedAtMs =
        typeof info?.startedAtMs === "number" && Number.isFinite(info.startedAtMs) && info.startedAtMs > 0
          ? info.startedAtMs
          : null;
      setRunStartedAtMs((prev) =>
        status === "running" || status === "needs_input" ? (reportedStartedAtMs ?? prev ?? Date.now()) : null,
      );
    },
    [],
  );

  const handleOpenReport = useCallback(
    (runId: string) => navigate({ page: "reports", reportId: runId }),
    [navigate],
  );

  const handleOpenHistory = useCallback(
    (sessionId?: string) => navigate({ page: "history", ...(sessionId ? { sessionId } : {}) }),
    [navigate],
  );

  const handleStopAI = useCallback(() => {
    stopGenerationRef.current?.();
  }, []);

  const deviceKind =
    normalizedPlatform === "desktop" ? "desktop" : normalizedPlatform === "web" ? "browser" : "mobile";

  const hudState = useMemo(
    () =>
      deriveDiveHUDState(
        chatRunHint
          ? { ...chatRunHint, deviceKind: chatRunHint.deviceKind ?? deviceKind }
          : {
              isRunning: runStatus === "running" || runStatus === "needs_input",
              hasPendingQuestion: runStatus === "needs_input",
              activeTurnPhase: runStatus === "running" ? "automating" : undefined,
              startedAtMs: runStartedAtMs,
              deviceKind,
            },
        runStartedAtMs,
        (key, fallback, options) => t(key, fallback, options),
      ),
    [chatRunHint, runStatus, runStartedAtMs, deviceKind, t],
  );

  const handleRemove = async () => {
    if (!device || removing) return;
    setRemoving(true);
    try {
      if (onRemoveDevice) await onRemoveDevice();
      else await coreApi.deleteDeviceInstance(device.pluginId, device.id);
      await refreshDevicesAndPlugins();
      addToast("success", t("devices.removeSuccess", "Device removed"));
      setConfirmRemove(false);
      navigate({ page: "devices" });
    } catch (err) {
      if (err instanceof ApiError && err.errorCode) {
        addToast("error", t(`errors.${err.errorCode}`, { defaultValue: err.message }));
      } else {
        addToast("error", err instanceof Error ? err.message : t("devices.removeFailed", "Failed to remove device"));
      }
    } finally {
      setRemoving(false);
    }
  };

  if (!device) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-wb-canvas p-6 text-center">
        <div className="text-[14px] font-semibold">{t("devices.stateOffline", "Device offline")}</div>
        <div className="text-[12px] text-wb-muted wb-mono">{pluginId}/{deviceId}</div>
        <button type="button" className="wb-pill-btn active:scale-[0.97]" onClick={() => navigate({ page: "devices" })}>
          <ArrowLeft size={13} />
          <span>{t("viewport.backToDevices", "Back to Devices")}</span>
        </button>
      </div>
    );
  }

  const isBrowser = normalizedPlatform === "web";
  const isDesktop = normalizedPlatform === "desktop";
  const renderHUD = () =>
    hudState.isActive ? (
      <DiveHUD
        intentText={hudState.intentText}
        actionText={hudState.actionText}
        isActive={hudState.isActive}
        startedAtMs={hudState.startedAtMs}
        onStop={handleStopAI}
      />
    ) : undefined;

  const slotContributor = extension?.deviceDetailSlots?.[pluginId] ?? extension?.deviceDetailSlots?.["*"];
  const slotCtx: DeviceDetailSlotContext = {
    pluginId,
    deviceId,
    device,
    generation,
    currentUrl,
    activeSessionId: sessions.activeSessionId,
    isAIActive: hudState.isActive,
    insertSkill: sessions.handleInsertSkill,
    route,
    capabilities,
    plugins,
    devices,
    skills,
    settings,
    language,
    resolvedTheme,
    navigate,
    openAddDeviceModal,
    refreshDevices: refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettings: refreshSettingsAndStorage,
    addToast,
  };
  const slotRightTabs = slotContributor?.rightPaneTabs ?? [];
  const allExtraTabs: Array<{ readonly id: string; readonly label: ReactNode; readonly content: ReactNode }> = [
    ...(secondaryTab ? [secondaryTab] : []),
    ...slotRightTabs.map((tab) => ({ id: tab.id, label: tab.label, content: tab.render(slotCtx) })),
  ];
  const matchedExtraTab = allExtraTabs.find((tab) => tab.id === activeDetailTab);
  const effectiveDetailTab = matchedExtraTab
    ? matchedExtraTab.id
    : activeDetailTab === "tools"
      ? "tools"
      : ("ai" as DetailTab);
  const resolvedLeftPane = leftPaneSlot !== undefined ? leftPaneSlot : slotContributor?.renderLeftPane?.(slotCtx);
  const resolvedTopStrip = slotContributor?.renderTopStrip?.(slotCtx);
  const resolvedTopbarExtra =
    topbarExtra || slotContributor?.renderTopbarActions ? (
      <>
        {topbarExtra}
        {slotContributor?.renderTopbarActions?.(slotCtx)}
      </>
    ) : undefined;

  const leftPane =
    resolvedLeftPane !== undefined ? (
      resolvedLeftPane
    ) : renderViewport ? (
      renderViewport({
        generation,
        isAIActive: hudState.isActive,
        diveHUD: renderHUD(),
        onGeneration: handleGeneration,
      })
    ) : isBrowser ? (
      <BrowserStageCard
        device={device}
        currentUrl={currentUrl}
        urlDraft={browserActions.urlDraft}
        navState={browserActions.navState}
        onDismissNavError={browserActions.dismissNavError}
        onUrlFocusChange={browserActions.handleUrlFocusChange}
        onRefreshDevices={() => void refreshDevicesAndPlugins()}
        resizingPreset={browserActions.resizingPreset}
        isWideCanvas={split.isWideCanvas}
        isAIActive={hudState.isActive}
        diveHUD={renderHUD()}
        onUrlDraftChange={browserActions.setUrlDraft}
        onNavigate={browserActions.handleNavigate}
        onAction={browserActions.handleBrowserAction}
        onResizePreset={browserActions.handleBrowserResize}
        onToggleWideCanvas={split.toggleWideCanvas}
        onGeneration={handleGeneration}
        onScreenshot={browserActions.handleSaveScreenshot}
        onOpenDevTools={browserActions.handleOpenDevTools}
      />
    ) : (
      <LiveViewportCanvas
        device={device}
        generation={generation}
        variant={isDesktop ? "display" : "phone"}
        isAIActive={hudState.isActive}
        diveHUD={renderHUD()}
        onGeneration={handleGeneration}
      />
    );

  const rightPane = (
    <>
      <DeviceDetailTopbar
        device={device}
        currentUrl={currentUrl || undefined}
        activeDetailTab={effectiveDetailTab}
        onChangeDetailTab={setActiveDetailTab}
        extraTabs={allExtraTabs.map((tab) => ({ id: tab.id, label: tab.label }))}
        topbarExtra={resolvedTopbarExtra}
        onBack={() => navigate({ page: "devices" })}
        onRequestRemove={device.deletable === true ? () => setConfirmRemove(true) : undefined}
        sessions={sessions.deviceSessions}
        activeSessionId={sessions.activeSessionId ?? ""}
        onSwitchSession={sessions.handleSwitchSession}
        onOpenHistory={handleOpenHistory}
        onNewSession={sessions.handleNewSession}
        onInsertSkill={sessions.handleInsertSkill}
      />
      {resolvedTopStrip}
      <div className={effectiveDetailTab === "ai" ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
        {renderChat ? (
          renderChat({
            sessionId: sessions.activeSessionId,
            stopGenerationRef,
            skillInsertToken: sessions.skillInsertToken,
          })
        ) : (
          <ChatApp
            stopGenerationRef={stopGenerationRef}
            pluginId={device.pluginId}
            deviceId={device.id}
            device={device}
            sessionId={sessions.activeSessionId}
            onSessionChange={sessions.handleSessionChange}
            onRunStatusChange={handleRunStatusChange}
            onRunHintChange={setChatRunHint}
            onOpenReport={handleOpenReport}
            skillInsertToken={sessions.skillInsertToken}
          />
        )}
      </div>
      <div className={effectiveDetailTab === "tools" ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
        <DeviceToolsPane device={device} generation={generation} />
      </div>
      {allExtraTabs.map((tab) => (
        <div key={tab.id} className={effectiveDetailTab === tab.id ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
          {tab.content}
        </div>
      ))}
    </>
  );

  return (
    <DeviceDetailPaneLayout
      containerRef={split.containerRef}
      browserSplitRatio={split.browserSplitRatio}
      isDraggingSplit={split.isDraggingSplit}
      workspaceAriaLabel={formatCompactDeviceLabel(device.name)}
      onStartSplitDrag={split.startSplitDrag}
      onDividerKeyDown={split.handleDividerKeyDown}
      leftPane={leftPane}
      rightPane={rightPane}
      modal={
        <MacDialog
          open={confirmRemove}
          onOpenChange={(open) => {
            if (!open && !removing) setConfirmRemove(false);
          }}
          title={t("devices.confirmRemoveTitle", "Remove device instance?")}
          closeAriaLabel={t("common.close", "Close")}
          maxWidth={420}
          footer={
            <>
              <button type="button" className="wb-pill-btn active:scale-[0.97]" disabled={removing} onClick={() => setConfirmRemove(false)}>
                {t("common.cancel", "Cancel")}
              </button>
              <button type="button" className="wb-pill-btn is-danger active:scale-[0.97]" disabled={removing} onClick={() => void handleRemove()}>
                {removing ? t("common.deleting", "Removing…") : t("common.remove", "Remove")}
              </button>
            </>
          }
        >
          <p className="m-0 text-[12.5px] text-wb-muted leading-relaxed">
            {t("devices.confirmRemoveBody", {
              name: device.name,
              pluginId: device.pluginId,
              deviceId: device.id,
              defaultValue: `Remove ${device.name} (${device.pluginId}/${device.id})? Session history will be kept.`,
            })}
          </p>
        </MacDialog>
      }
    />
  );
}

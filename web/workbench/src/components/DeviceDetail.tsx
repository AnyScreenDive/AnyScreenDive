import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ChatApp } from "../chat/index.ts";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import type { DeviceDetailSlotContext } from "../extensions/types.ts";
import { computeFitWindowSize } from "../lib/input-codec.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { BrowserStageCard, type BrowserStageAction } from "./BrowserStageCard.tsx";
import { DeviceDetailTopbar, formatCompactDeviceLabel, type DetailTab } from "./DeviceDetailTopbar.tsx";
import { DeviceToolsPane } from "./DeviceToolsPane.tsx";
import { DiveHUD, deriveDiveHUDState, type ChatRunHint } from "./DiveHUD.tsx";
import type { NavigationMeta } from "../workers/media-worker.ts";
import { LiveViewportCanvas } from "./LiveViewportCanvas.tsx";
import type { SessionDrawerItem } from "./SessionDrawerPopover.tsx";
import { MacDialog } from "./ui/MacPrimitives.tsx";

function readInitialSessionIdFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const queryIdx = window.location.hash.indexOf("?");
  if (queryIdx < 0) return null;
  const sid = new URLSearchParams(window.location.hash.slice(queryIdx + 1)).get("sessionId");
  return sid && sid.trim() ? sid.trim() : null;
}

function updateHashSessionId(pluginId: string, deviceId: string, sessionId: string | null): void {
  if (typeof window === "undefined") return;
  const base = `#/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}`;
  const queryIdx = window.location.hash.indexOf("?");
  const params = new URLSearchParams(queryIdx >= 0 ? window.location.hash.slice(queryIdx + 1) : "");
  if (sessionId) params.set("sessionId", sessionId);
  else params.delete("sessionId");
  const qs = params.toString();
  const next = qs ? `${base}?${qs}` : base;
  if (window.location.hash !== next) {
    window.history.replaceState(null, "", next);
  }
}

function isSafeDevToolsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function cleanUrlDraft(raw: string): string {
  return raw.trim().toLowerCase() === "about:blank" ? "" : raw;
}

function readCommittedToolUrl(res: unknown): string {
  const data = res && typeof res === "object" ? (res as { data?: unknown }).data : null;
  if (!data || typeof data !== "object") return "";
  const rec = data as { url?: unknown; currentUrl?: unknown };
  for (const value of [rec.url, rec.currentUrl]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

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

const MIN_SPLIT_RATIO = 0.26;
const MAX_SPLIT_RATIO = 0.78;
const WIDE_CANVAS_THRESHOLD = 0.72;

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
    device && (normalizedPlatform === "web" || normalizedPlatform === "desktop")
      ? 0.6
      : 0.33;
  const [activeDetailTab, setActiveDetailTab] = useState<string>("ai");
  const [browserSplitRatio, setBrowserSplitRatio] = useState(defaultSplitRatio);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [generation, setGeneration] = useState<number | null>(null);
  const [currentUrl, setCurrentUrl] = useState<string>(() =>
    typeof device?.meta?.currentUrl === "string" ? device.meta.currentUrl : "",
  );
  const [urlDraft, setUrlDraft] = useState<string>("");
  const [navState, setNavState] = useState<NavigationMeta | null>(null);
  const [runStatus, setRunStatus] = useState<"idle" | "running" | "needs_input" | "error">("idle");
  const [chatRunHint, setChatRunHint] = useState<ChatRunHint | null>(null);
  const [runStartedAtMs, setRunStartedAtMs] = useState<number | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => initialSessionId?.trim() || readInitialSessionIdFromHash(),
  );
  const stopGenerationRef = useRef<(() => void) | null>(null);
  const [deviceSessions, setDeviceSessions] = useState<SessionDrawerItem[]>([]);
  const [skillInsertToken, setSkillInsertToken] = useState<{ readonly id: number; readonly text: string } | null>(null);

  const userDraggedSplitRef = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const urlFocusedRef = useRef(false);
  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const navSeqRef = useRef(0);
  const resizeInFlightRef = useRef(false);
  const queuedResizeRef = useRef<{ preset: string; rect: { width: number; height: number } } | null>(null);
  const mountedRef = useRef(true);
  const [resizingPreset, setResizingPreset] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (!userDraggedSplitRef.current) setBrowserSplitRatio(defaultSplitRatio);
  }, [defaultSplitRatio]);
  const skillSeqRef = useRef(0);
  const userRequestedNewSessionRef = useRef(false);
  const initialSessionCheckedRef = useRef(false);

  const pendingSkillInsert = useWorkbenchStore((s) => s.pendingSkillInsert);
  const clearPendingSkillInsert = useWorkbenchStore((s) => s.clearPendingSkillInsert);
  useEffect(() => {
    if (!pendingSkillInsert) return;
    skillSeqRef.current += 1;
    setActiveDetailTab("ai");
    setSkillInsertToken({ id: skillSeqRef.current, text: pendingSkillInsert.text });
    clearPendingSkillInsert();
  }, [pendingSkillInsert, clearPendingSkillInsert]);

  const refreshDeviceSessions = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ pluginId, deviceId, limit: "100" });
      const res = await fetch(`/api/v1/sessions?${qs.toString()}`, { credentials: "same-origin" });
      if (!res.ok) return;
      const data = (await res.json()) as { sessions?: SessionDrawerItem[] };
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      setDeviceSessions(list);
      if (!initialSessionCheckedRef.current) {
        initialSessionCheckedRef.current = true;
        if (!initialSessionId && !readInitialSessionIdFromHash() && !userRequestedNewSessionRef.current && list.length > 0) {
          const firstId = list[0]?.sessionId;
          if (firstId) {
            setActiveSessionId((prev) => {
              if (prev !== null || userRequestedNewSessionRef.current) return prev;
              updateHashSessionId(pluginId, deviceId, firstId);
              return firstId;
            });
          }
        }
      }
    } catch {
      /* ignore transient fetch errors */
    }
  }, [pluginId, deviceId, initialSessionId]);

  useEffect(() => {
    void refreshDeviceSessions();
  }, [refreshDeviceSessions]);

  useEffect(() => {
    const metaUrl = typeof device?.meta?.currentUrl === "string" ? device.meta.currentUrl.trim() : "";
    if (!metaUrl) return;
    setCurrentUrl((prev) => (prev.trim() ? prev : metaUrl));
  }, [device?.meta?.currentUrl]);

  useEffect(() => {
    if (urlFocusedRef.current) return;
    setUrlDraft(cleanUrlDraft(currentUrl));
  }, [currentUrl]);

  const handleUrlFocusChange = useCallback((focused: boolean) => {
    urlFocusedRef.current = focused;
    if (!focused) setUrlDraft(cleanUrlDraft(currentUrlRef.current));
  }, []);

  const handleGeneration = useCallback((gen: number, url?: string, meta?: NavigationMeta) => {
    setGeneration(gen);
    if (url !== undefined) setCurrentUrl(url);
    if (meta?.navigationState) {
      setNavState(meta);
      if (meta.navigationState !== "loading") navSeqRef.current += 1;
    } else if (url !== undefined) {
      navSeqRef.current += 1;
    }
  }, []);

  const handleRunStatusChange = useCallback(
    (status: "idle" | "running" | "needs_input" | "error", info?: { startedAtMs?: number | null }) => {
      setRunStatus(status);
      const reportedStartedAtMs =
        typeof info?.startedAtMs === "number" && Number.isFinite(info.startedAtMs) && info.startedAtMs > 0
          ? info.startedAtMs
          : null;
      setRunStartedAtMs((prev) =>
        status === "running" || status === "needs_input"
          ? (reportedStartedAtMs ?? prev ?? Date.now())
          : null,
      );
    },
    [],
  );

  const handleOpenReport = useCallback(
    (runId: string) => {
      navigate({ page: "reports", reportId: runId });
    },
    [navigate],
  );

  const handleSessionChange = useCallback(
    (nextSessionId: string | null) => {
      if (nextSessionId) {
        userRequestedNewSessionRef.current = false;
        setActiveSessionId(nextSessionId);
        updateHashSessionId(pluginId, deviceId, nextSessionId);
        void refreshDeviceSessions();
      } else {
        userRequestedNewSessionRef.current = true;
        setActiveSessionId(null);
        updateHashSessionId(pluginId, deviceId, null);
      }
    },
    [pluginId, deviceId, refreshDeviceSessions],
  );

  const handleSwitchSession = useCallback(
    (nextSessionId: string) => {
      userRequestedNewSessionRef.current = false;
      setActiveDetailTab("ai");
      if (nextSessionId === activeSessionId) return;
      setActiveSessionId(nextSessionId);
      updateHashSessionId(pluginId, deviceId, nextSessionId);
    },
    [activeSessionId, pluginId, deviceId],
  );

  const handleNewSession = useCallback(() => {
    userRequestedNewSessionRef.current = true;
    setActiveDetailTab("ai");
    setActiveSessionId(null);
    updateHashSessionId(pluginId, deviceId, null);
  }, [pluginId, deviceId]);

  const handleOpenHistory = useCallback(
    (sessionId?: string) => {
      navigate({ page: "history", ...(sessionId ? { sessionId } : {}) });
    },
    [navigate],
  );

  const handleInsertSkill = useCallback((skillName: string) => {
    setActiveDetailTab("ai");
    skillSeqRef.current += 1;
    setSkillInsertToken({ id: skillSeqRef.current, text: `/skill:${skillName} ` });
  }, []);

  const handleStopAI = useCallback(() => {
    stopGenerationRef.current?.();
  }, []);

  const deviceKind =
    normalizedPlatform === "desktop"
      ? "desktop"
      : normalizedPlatform === "web"
        ? "browser"
        : "mobile";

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
      if (onRemoveDevice) {
        await onRemoveDevice();
      } else {
        await coreApi.deleteDeviceInstance(device.pluginId, device.id);
      }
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

  const navigateUrl = async (raw: string) => {
    if (!device) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const normalized = /^(?:https?:\/\/|about:)/i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const seq = ++navSeqRef.current;
    setUrlDraft(normalized);
    setNavState({ navigationState: "loading", navigatingUrl: normalized });
    try {
      const res = await coreApi.invokeDeviceTool(
        device.pluginId,
        device.id,
        device.pluginId,
        "navigate",
        { url: normalized },
        generation ?? undefined,
      );
      if (navSeqRef.current !== seq || !mountedRef.current) return;
      if (res && typeof res === "object" && (res as { ok?: boolean }).ok === false) {
        const errText = (res as { error?: string; summary?: string }).error ?? (res as { summary?: string }).summary ?? t("viewport.navFailed", "Failed to open page");
        setNavState({ navigationState: "failed", navigatingUrl: normalized, navigationError: errText });
        return;
      }
      const committedUrl = readCommittedToolUrl(res);
      if (committedUrl) setCurrentUrl(committedUrl);
      setNavState({ navigationState: "idle" });
    } catch (err) {
      if (navSeqRef.current !== seq || !mountedRef.current) return;
      const msg = err instanceof Error ? err.message : t("tools.failed", "Navigation failed");
      setNavState({ navigationState: "failed", navigatingUrl: normalized, navigationError: msg });
      addToast("error", msg);
    }
  };

  const handleBrowserAction = (action: BrowserStageAction) => {
    if (!device) return;
    if (action === "delete") {
      setConfirmRemove(true);
      return;
    }
    const runNavigationTool = (toolName: "navigate" | "back" | "forward", args: Record<string, unknown>) => {
      const seq = ++navSeqRef.current;
      setNavState({ navigationState: "loading", ...(action === "reload" && currentUrlRef.current ? { navigatingUrl: currentUrlRef.current } : {}) });
      void coreApi
        .invokeDeviceTool(device.pluginId, device.id, device.pluginId, toolName, args, generation ?? undefined)
        .then((res) => {
          if (navSeqRef.current !== seq || !mountedRef.current) return;
          if (res && typeof res === "object" && (res as { ok?: boolean }).ok === false) {
            const errObj = res as { error?: string; summary?: string };
            setNavState({
              navigationState: "failed",
              navigationError: errObj.error ?? errObj.summary ?? t("viewport.navFailed", "Failed to open page"),
            });
            return;
          }
          const committedUrl = readCommittedToolUrl(res);
          if (committedUrl) setCurrentUrl(committedUrl);
          setNavState({ navigationState: "idle" });
        })
        .catch((err) => {
          if (navSeqRef.current !== seq || !mountedRef.current) return;
          const msg = err instanceof Error ? err.message : t("tools.failed", "Tool execution failed");
          setNavState({ navigationState: "failed", navigationError: msg });
          addToast("error", msg);
        });
    };
    if (action === "reload") {
      runNavigationTool("navigate", { reload: true });
      return;
    }
    if (action === "back") {
      runNavigationTool("back", {});
      return;
    }
    runNavigationTool("forward", {});
  };

  const handleBrowserResize = (preset: string, rect: { width: number; height: number }) => {
    if (!device) return;
    if (resizeInFlightRef.current) {
      queuedResizeRef.current = { preset, rect };
      return;
    }
    const run = async (nextPreset: string, nextRect: { width: number; height: number }) => {
      resizeInFlightRef.current = true;
      if (mountedRef.current) setResizingPreset(true);
      try {
        const target =
          nextPreset === "1440x900"
            ? { width: 1440, height: 900 }
            : nextPreset === "1920x1080"
              ? { width: 1920, height: 1080 }
              : nextPreset === "2560x1440"
                ? { width: 2560, height: 1440 }
                : computeFitWindowSize(nextRect.width, nextRect.height);
        await coreApi.sendDeviceInput(device.pluginId, device.id, [{ type: "resize", ...target }]);
        await refreshDevicesAndPlugins();
      } catch (err) {
        if (mountedRef.current) {
          addToast("error", err instanceof Error ? err.message : t("viewport.resizeFailed", "Failed to resize viewport"));
        }
      } finally {
        resizeInFlightRef.current = false;
        const queued = queuedResizeRef.current;
        queuedResizeRef.current = null;
        if (queued && mountedRef.current) {
          void run(queued.preset, queued.rect);
        } else if (mountedRef.current) {
          setResizingPreset(false);
        }
      }
    };
    void run(preset, rect);
  };

  const handleSaveScreenshot = useCallback(
    (blob?: Blob | null) => {
      if (!blob || !device) {
        addToast("error", t("viewport.screenshotFailed", "Failed to capture screenshot"));
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement("a"), {
        href: url,
        download: `${device.id}-${Date.now()}.jpg`,
      });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      addToast("success", t("viewport.screenshotSaved", "Screenshot saved"));
    },
    [device, addToast, t],
  );

  const startSplitDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    userDraggedSplitRef.current = true;
    dragCleanupRef.current?.();
    const startX = e.clientX;
    const startVal = browserSplitRatio;
    const totalW = containerRef.current?.getBoundingClientRect().width || 1200;
    const el = e.currentTarget;
    const pid = e.pointerId;
    setIsDraggingSplit(true);
    try {
      el.setPointerCapture(pid);
    } catch {}
    const onMove = (ev: PointerEvent) => {
      setBrowserSplitRatio(Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, startVal + (ev.clientX - startX) / totalW)));
    };
    const cleanup = () => {
      setIsDraggingSplit(false);
      window.removeEventListener("pointermove", onMove);
      for (const evt of ["pointerup", "pointercancel", "blur"] as const) window.removeEventListener(evt, cleanup);
      try {
        if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid);
      } catch {}
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    for (const evt of ["pointerup", "pointercancel", "blur"] as const) window.addEventListener(evt, cleanup);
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
  const devtoolsPath = typeof device.meta?.devtoolsPath === "string" && device.meta.devtoolsPath.trim()
    ? device.meta.devtoolsPath.trim()
    : null;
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
    activeSessionId,
    isAIActive: hudState.isActive,
    insertSkill: handleInsertSkill,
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

  return (
    <div ref={containerRef} className="wb-detail-layout flex-1 min-h-0 flex overflow-hidden bg-wb-canvas">
      <div
        className="wb-detail-stage-pane"
        style={{ width: `${Math.round(browserSplitRatio * 100)}%` }}
      >
        {resolvedLeftPane !== undefined ? (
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
            urlDraft={urlDraft}
            navState={navState}
            onDismissNavError={() => setNavState((prev) => (prev?.navigationState === "failed" ? { navigationState: "idle" } : prev))}
            onUrlFocusChange={handleUrlFocusChange}
            onRefreshDevices={() => void refreshDevicesAndPlugins()}
            resizingPreset={resizingPreset}
            isWideCanvas={browserSplitRatio >= WIDE_CANVAS_THRESHOLD}
            isAIActive={hudState.isActive}
            diveHUD={renderHUD()}
            onUrlDraftChange={setUrlDraft}
            onNavigate={(e: FormEvent) => {
              e.preventDefault();
              void navigateUrl(urlDraft);
            }}
            onAction={handleBrowserAction}
            onResizePreset={handleBrowserResize}
            onToggleWideCanvas={() => {
              userDraggedSplitRef.current = true;
              setBrowserSplitRatio((r) => (r >= WIDE_CANVAS_THRESHOLD ? 0.6 : MAX_SPLIT_RATIO));
            }}
            onGeneration={handleGeneration}
            onScreenshot={handleSaveScreenshot}
            onOpenDevTools={
              devtoolsPath
                ? () => {
                    void fetch(devtoolsPath, { credentials: "same-origin" })
                      .then(async (r) => {
                        if (!mountedRef.current) return;
                        if (!r.ok) {
                          addToast(
                            "error",
                            r.status === 401
                              ? t("errors.UNAUTHORIZED", "Authentication required. Open via AnyScreenDive bootstrap URL.")
                              : t("viewport.devToolsUnavailable", "Start the browser stream first to open DevTools"),
                          );
                          return;
                        }
                        const tabs = (await r.json()) as Array<{ devtoolsFrontendUrl?: string }>;
                        if (!mountedRef.current) return;
                        const candidate = tabs.find((x) => x.devtoolsFrontendUrl)?.devtoolsFrontendUrl ?? devtoolsPath;
                        if (!isSafeDevToolsUrl(candidate)) {
                          addToast("error", t("viewport.devToolsUnavailable", "Blocked unsafe DevTools URL"));
                          return;
                        }
                        window.open(candidate, "_blank", "noopener,noreferrer");
                      })
                      .catch(() => addToast("error", t("viewport.devToolsUnavailable", "Start the browser stream first to open DevTools")));
                  }
                : undefined
            }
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
        )}
      </div>

      <div
        className={`wb-split-divider${isDraggingSplit ? " is-dragging" : ""}`}
        onPointerDown={startSplitDrag}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.06 : 0.02;
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            userDraggedSplitRef.current = true;
            setBrowserSplitRatio((r) => Math.max(MIN_SPLIT_RATIO, Number((r - step).toFixed(3))));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            userDraggedSplitRef.current = true;
            setBrowserSplitRatio((r) => Math.min(MAX_SPLIT_RATIO, Number((r + step).toFixed(3))));
          }
        }}
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t("viewport.resizeSplitPane", "Resize viewport and workspace")}
        aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
        aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
        aria-valuenow={Math.round(browserSplitRatio * 100)}
      />

      <section className="wb-right-workspace flex-1 min-h-0 flex flex-col bg-wb-card overflow-hidden" aria-label={formatCompactDeviceLabel(device.name)}>
        <DeviceDetailTopbar
          device={device}
          currentUrl={currentUrl || undefined}
          activeDetailTab={effectiveDetailTab}
          onChangeDetailTab={setActiveDetailTab}
          extraTabs={allExtraTabs.map((tab) => ({ id: tab.id, label: tab.label }))}
          topbarExtra={resolvedTopbarExtra}
          onBack={() => navigate({ page: "devices" })}
          onRequestRemove={device.deletable === true ? () => setConfirmRemove(true) : undefined}
          sessions={deviceSessions}
          activeSessionId={activeSessionId ?? ""}
          onSwitchSession={handleSwitchSession}
          onOpenHistory={handleOpenHistory}
          onNewSession={handleNewSession}
          onInsertSkill={handleInsertSkill}
        />
        {resolvedTopStrip}

        <div className={effectiveDetailTab === "ai" ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
          {renderChat ? (
            renderChat({
              sessionId: activeSessionId,
              stopGenerationRef,
              skillInsertToken,
            })
          ) : (
            <ChatApp
              stopGenerationRef={stopGenerationRef}
              pluginId={device.pluginId}
              deviceId={device.id}
              device={device}
              sessionId={activeSessionId}
              onSessionChange={handleSessionChange}
              onRunStatusChange={handleRunStatusChange}
              onRunHintChange={setChatRunHint}
              onOpenReport={handleOpenReport}
              skillInsertToken={skillInsertToken}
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
      </section>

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
    </div>
  );
}

import { useCallback, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  AlertCircle,
  Camera,
  ChevronLeft,
  ChevronRight,
  Code2,
  Globe,
  Lock,
  Maximize2,
  Minimize2,
  RotateCw,
  WifiOff,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO } from "../store/types.ts";
import { resolveStableViewportSize } from "../lib/input-codec.ts";
import type { MediaTelemetry, NavigationMeta } from "../workers/media-worker.ts";
import { LiveStatusDot } from "./BrandLogo.tsx";
import {
  INITIAL_MEDIA_TELEMETRY,
  LiveViewportCanvas,
  VisualCueOverlay,
  useFittedFrameBox,
  type LiveViewportHandle,
} from "./LiveViewportCanvas.tsx";
import { MacSelect } from "./ui/MacPrimitives.tsx";
import {
  sanitizeLiveViewError,
  syncLiveViewResolution,
  useDeviceLiveView,
} from "./useDeviceLiveView.ts";

function base64ToBlob(b64: string, mimeType: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || "image/jpeg" });
}

export type BrowserStageAction = "back" | "forward" | "reload" | "delete";

export interface BrowserStageCardProps {
  readonly device: DeviceItemDTO;
  readonly currentUrl: string;
  readonly urlDraft: string;
  readonly navState?: NavigationMeta | null;
  readonly onDismissNavError?: () => void;
  readonly onUrlFocusChange?: (focused: boolean) => void;
  readonly onRefreshDevices?: () => void;
  readonly resizingPreset?: boolean;
  readonly isWideCanvas: boolean;
  readonly isAIActive: boolean;
  readonly diveHUD?: ReactNode;
  readonly onUrlDraftChange: (next: string) => void;
  readonly onNavigate: (e: FormEvent) => void;
  readonly onAction: (action: BrowserStageAction) => void;
  readonly onResizePreset: (preset: string, containerRect: { width: number; height: number }) => void;
  readonly onToggleWideCanvas: () => void;
  readonly onGeneration?: (generation: number, currentUrl?: string, meta?: NavigationMeta) => void;
  readonly onScreenshot: (blob?: Blob | null) => void;
  readonly onOpenDevTools?: () => void;
}

const ICON_BTN_BASE =
  "appearance-none w-[26px] h-[26px] items-center justify-center border-0 rounded-md bg-transparent text-wb-muted hover:text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color,color] duration-150 cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed";
const ICON_BTN = `inline-flex ${ICON_BTN_BASE}`;

const CHROME_HEADERS_H = 78;

export function BrowserStageCard(p: BrowserStageCardProps) {
  const { t } = useTranslation();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const handleRef = useRef<LiveViewportHandle | null>(null);
  const [tel, setTel] = useState<MediaTelemetry>(INITIAL_MEDIA_TELEMETRY);
  const [capturing, setCapturing] = useState(false);
  const [isUrlFocused, setIsUrlFocused] = useState(false);
  const handleLiveHandleReady = useCallback((h: LiveViewportHandle | null) => {
    handleRef.current = h;
  }, []);

  const liveView = p.device.liveView ?? null;
  const liveViewPath =
    typeof liveView?.path === "string" && liveView.path.trim()
      ? liveView.path.trim()
      : null;
  const declaredLiveState = typeof liveView?.state === "string" ? liveView.state : null;
  const sanitizedLiveError = sanitizeLiveViewError(liveView?.error);

  const { viewState, iframeEpoch, liveConnected, cues, retryProbe } = useDeviceLiveView({
    pluginId: p.device.pluginId,
    deviceId: p.device.id,
    liveViewPath,
    declaredState: declaredLiveState,
    onGeneration: p.onGeneration,
    onLiveViewResize: (w, h) => syncLiveViewResolution(w, h, iframeRef.current),
    onRefreshDevices: p.onRefreshDevices,
  });

  const isLiveReady = !liveViewPath || viewState === "ready";
  const isNavLoading = p.navState?.navigationState === "loading";
  const navError =
    p.navState?.navigationState === "failed"
      ? p.navState.navigationError || t("viewport.navFailed", "Failed to open page")
      : null;
  const displayedUrl = isUrlFocused
    ? p.urlDraft
    : isNavLoading && p.navState?.navigatingUrl
      ? p.navState.navigatingUrl
      : p.urlDraft;

  const capScale = Number(p.device.capabilities.scaleFactor);
  const rawDsf = Number.isFinite(capScale) && capScale > 0 ? capScale : Number(p.device.meta?.deviceScaleFactor);
  const dsf = Number.isFinite(rawDsf) && rawDsf > 1 ? rawDsf : 1;
  const capLogicalW = Number(p.device.capabilities.logicalWidth);
  const capLogicalH = Number(p.device.capabilities.logicalHeight);
  const metaLogicalW = Number.isFinite(capLogicalW) && capLogicalW > 0 ? capLogicalW : Number(p.device.meta?.logicalWidth);
  const metaLogicalH = Number.isFinite(capLogicalH) && capLogicalH > 0 ? capLogicalH : Number(p.device.meta?.logicalHeight);
  const logicalW =
    Number.isFinite(metaLogicalW) && metaLogicalW > 0
      ? Math.round(metaLogicalW)
      : tel.width > 0
        ? Math.round(tel.width / dsf)
        : p.device.capabilities.nativeWidth || 0;
  const logicalH =
    Number.isFinite(metaLogicalH) && metaLogicalH > 0
      ? Math.round(metaLogicalH)
      : tel.height > 0
        ? Math.round(tel.height / dsf)
        : p.device.capabilities.nativeHeight || 0;

  const stableAspect = resolveStableViewportSize(
    {
      logicalWidth: metaLogicalW,
      logicalHeight: metaLogicalH,
      nativeWidth: Number(p.device.capabilities.nativeWidth),
      nativeHeight: Number(p.device.capabilities.nativeHeight),
      frameWidth: tel.width,
      frameHeight: tel.height,
    },
    { width: 1920, height: 1080 },
  );
  const aspectW = stableAspect.width;
  const aspectH = stableAspect.height;
  const fitted = useFittedFrameBox(stageRef, aspectW, aspectH, 28, CHROME_HEADERS_H + 28);

  useLayoutEffect(() => {
    if (!liveViewPath || logicalW <= 0 || logicalH <= 0) return;
    syncLiveViewResolution(logicalW, logicalH, iframeRef.current);
  }, [liveViewPath, logicalW, logicalH]);

  const supportsResize = p.device.capabilities.inputs.includes("resize");
  const connected = liveViewPath ? isLiveReady && liveConnected : tel.connected;
  const trimmedUrl = (p.currentUrl || "").trim();
  const isBlank =
    isLiveReady && !isNavLoading && connected && (liveViewPath || tel.decodedFrames > 0) && trimmedUrl.toLowerCase() === "about:blank";

  const statusColor = liveViewPath && viewState === "preparing"
    ? "var(--wb-accent)"
    : liveViewPath && (viewState === "unavailable" || viewState === "unauthorized")
      ? "var(--wb-red)"
      : connected
        ? "var(--wb-green)"
        : "var(--wb-orange)";

  const statusLabel = liveViewPath && viewState === "preparing"
    ? t("viewport.preparingRuntimeTitle", "Preparing remote display")
    : liveViewPath && viewState === "unauthorized"
      ? t("viewport.unauthorizedTitle", "Sign in required")
      : liveViewPath && viewState === "unavailable"
        ? t("viewport.unavailableTitle", "Remote display unavailable")
        : !connected
          ? t("viewport.connectingShort", "Connecting")
          : p.isAIActive
            ? t("devices.stateLeased", "In use")
            : t("devices.stateAvailable", "Available");

  const handleCapture = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      if (liveViewPath) {
        try {
          const data = await coreApi.getDeviceScreenshot(p.device.pluginId, p.device.id);
          p.onScreenshot(data.dataBase64 ? base64ToBlob(data.dataBase64, data.mimeType ?? "image/jpeg") : null);
        } catch {
          p.onScreenshot(null);
        }
        return;
      }
      if (!handleRef.current) return;
      p.onScreenshot(await handleRef.current.captureScreenshot());
    } finally {
      setCapturing(false);
    }
  };

  const glassStyle = {
    background: "var(--wb-glass-bg)",
    backdropFilter: "var(--wb-glass-filter)",
    WebkitBackdropFilter: "var(--wb-glass-filter)",
  };

  return (
    <div ref={stageRef} className="relative w-full h-full flex flex-col items-center justify-center min-h-0 px-3.5 py-3 overflow-hidden bg-wb-canvas">
      <div
        className={`@container max-w-full flex flex-col rounded-[11px] overflow-hidden transition-[box-shadow,border-color] duration-200 bg-wb-card ${
          p.isAIActive
            ? "border-[0.75px] border-wb-accent/65"
            : "border-[0.5px] border-wb-sep"
        }`}
        style={{
          width: fitted ? `${fitted.width}px` : "100%",
          boxShadow: p.isAIActive
            ? "0 0 0 1.5px color-mix(in srgb, var(--wb-accent) 42%, transparent), var(--wb-shadow-modal)"
            : "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-modal)",
        }}
      >
        <div
          className="min-h-[38px] flex items-center gap-1.5 @[360px]:gap-2 px-2 @[360px]:px-2.5 py-[5px] shrink-0 border-b-[0.5px] border-wb-sep"
          style={{
            background: "var(--wb-surface-bar)",
            backdropFilter: "var(--wb-glass-filter)",
            WebkitBackdropFilter: "var(--wb-glass-filter)",
          }}
        >
          <div className="hidden @[320px]:flex items-center gap-[6px] pr-1 shrink-0" aria-hidden="true">
            <span className="w-[10px] h-[10px] rounded-full bg-[#ff5f57] border-[0.5px]" style={{ borderColor: "var(--wb-traffic-border)" }} />
            <span className="w-[10px] h-[10px] rounded-full bg-[#febc2e] border-[0.5px]" style={{ borderColor: "var(--wb-traffic-border)" }} />
            <span className="w-[10px] h-[10px] rounded-full bg-[#28c840] border-[0.5px]" style={{ borderColor: "var(--wb-traffic-border)" }} />
          </div>
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <LiveStatusDot color={statusColor} isActive={connected} />
            <span className="text-[12.5px] font-semibold truncate min-w-0" title={p.device.name}>
              {p.device.name}
            </span>
            <span className="hidden @[420px]:inline text-[11px] whitespace-nowrap shrink-0 text-wb-muted">
              {statusLabel}
            </span>
          </div>
          <div className="flex items-center gap-[5px] shrink-0">
            {supportsResize && (() => {
              const currentSizeValue = logicalW > 0 && logicalH > 0 ? `${logicalW}x${logicalH}` : "";
              const presetOptions = [
                { value: "1440x900", label: "1440×900" },
                { value: "1920x1080", label: t("viewport.resize1080p", "1920×1080") },
                { value: "2560x1440", label: t("viewport.resize1440p", "2560×1440") },
                ...(currentSizeValue && currentSizeValue !== "1440x900" && currentSizeValue !== "1920x1080" && currentSizeValue !== "2560x1440"
                  ? [{ value: currentSizeValue, label: `${logicalW}×${logicalH}` }]
                  : []),
                { value: "fit", label: t("viewport.resizeFitWindow", "Fit Window") },
              ];
              return (
                <MacSelect
                  compact
                  disabled={!isLiveReady || Boolean(p.resizingPreset)}
                  value={currentSizeValue || null}
                  onValueChange={(preset) => {
                    if (preset === currentSizeValue) return;
                    const rect = stageRef.current?.getBoundingClientRect();
                    p.onResizePreset(preset, {
                      width: Math.max(0, (rect?.width ?? 1280) - 28),
                      height: Math.max(0, (rect?.height ?? 720) - CHROME_HEADERS_H - 28),
                    });
                  }}
                  ariaLabel={t("viewport.resizeLabel", "Resolution")}
                  placeholder={logicalW > 0 && logicalH > 0 ? `${logicalW}×${logicalH}` : t("viewport.resizeLabel", "Resolution")}
                  options={presetOptions}
                />
              );
            })()}
          </div>
        </div>

        <form
          className="relative h-10 flex items-center gap-1 @[360px]:gap-1.5 px-1.5 @[360px]:px-2.5 shrink-0 border-b-[0.5px] border-wb-sep overflow-hidden"
          style={{
            background: "var(--wb-surface-bar)",
            backdropFilter: "var(--wb-glass-filter)",
            WebkitBackdropFilter: "var(--wb-glass-filter)",
          }}
          onSubmit={p.onNavigate}
        >
          {isNavLoading && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-wb-accent/15"
              role="progressbar"
              aria-label={t("viewport.navLoading", "Loading…")}
            >
              <div className="wb-nav-progress-bar h-full w-[42%] rounded-full bg-wb-accent" />
            </div>
          )}
          <div className="inline-flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              className={`hidden @[340px]:inline-flex ${ICON_BTN_BASE}`}
              disabled={!connected || !isLiveReady || isNavLoading}
              onClick={() => p.onAction("back")}
              title={t("viewport.browserBack", "Back")}
              aria-label={t("viewport.browserBack", "Back")}
            >
              <ChevronLeft size={13.5} />
            </button>
            <button
              type="button"
              className={`hidden @[340px]:inline-flex ${ICON_BTN_BASE}`}
              disabled={!connected || !isLiveReady || isNavLoading}
              onClick={() => p.onAction("forward")}
              title={t("viewport.browserForward", "Forward")}
              aria-label={t("viewport.browserForward", "Forward")}
            >
              <ChevronRight size={13.5} />
            </button>
            <button
              type="button"
              className={ICON_BTN}
              disabled={!connected || !isLiveReady}
              onClick={() => p.onAction("reload")}
              title={t("viewport.browserReload", "Reload")}
              aria-label={t("viewport.browserReload", "Reload")}
            >
              <RotateCw size={12} className={isNavLoading ? "animate-spin text-wb-accent" : undefined} />
            </button>
          </div>
          <div
            className={`flex-1 min-w-0 h-[26px] flex items-center gap-2 px-2 rounded-[7px] bg-wb-input border-[0.5px] ${
              navError ? "border-wb-red/70" : isNavLoading ? "border-wb-accent/60" : "border-wb-pill-border"
            } focus-within:border-wb-accent focus-within:ring-2 focus-within:ring-wb-accent/20 transition-colors duration-150 ${
              !isLiveReady ? "opacity-60" : ""
            }`}
          >
            <span className="inline-flex items-center shrink-0 text-wb-muted" aria-hidden="true">
              {liveViewPath && (viewState === "unavailable" || viewState === "unauthorized") ? (
                <AlertCircle size={11} className="text-wb-red" />
              ) : !connected && isLiveReady ? (
                <WifiOff size={11} className="text-wb-orange" />
              ) : displayedUrl.startsWith("https://") ? (
                <Lock size={10.5} className="text-wb-green" />
              ) : (
                <Globe size={11} />
              )}
            </span>
            <input
              ref={urlInputRef}
              className="flex-1 min-w-0 h-full border-0 outline-none bg-transparent text-[11.5px] wb-mono text-wb-text truncate disabled:cursor-not-allowed"
              placeholder={t("viewport.urlPlaceholder", "Enter URL…")}
              aria-label={t("viewport.addressBar", "Address bar")}
              title={displayedUrl || undefined}
              disabled={!isLiveReady}
              value={displayedUrl}
              onFocus={() => {
                setIsUrlFocused(true);
                p.onUrlFocusChange?.(true);
              }}
              onBlur={() => {
                setIsUrlFocused(false);
                p.onUrlFocusChange?.(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setIsUrlFocused(false);
                  p.onUrlFocusChange?.(false);
                  e.currentTarget.blur();
                }
              }}
              onChange={(e) => p.onUrlDraftChange(e.target.value)}
              spellCheck={false}
            />
            {liveViewPath ? (
              viewState === "ready" ? (
                <span className="hidden @[400px]:inline-flex items-center gap-1 px-1.5 py-[1.5px] rounded-full text-[10.5px] font-medium whitespace-nowrap shrink-0 wb-tabular bg-wb-subtle text-wb-muted">
                  <span className={`w-[5.5px] h-[5.5px] rounded-full ${liveConnected ? "bg-wb-green" : "bg-wb-orange"}`} />
                  <span>{liveConnected ? t("viewport.live", "Live") : t("viewport.connectingShort", "Connecting")}</span>
                </span>
              ) : null
            ) : tel.decodedFrames > 0 || connected ? (
              <span className="hidden @[400px]:inline-flex items-center gap-1 px-1.5 py-[1.5px] rounded-full text-[10.5px] font-medium whitespace-nowrap shrink-0 wb-tabular bg-wb-subtle text-wb-muted">
                <span className={`w-[5.5px] h-[5.5px] rounded-full ${tel.decodedFrames > 0 ? "bg-wb-green" : "bg-wb-orange"}`} />
                <span>
                  {tel.decodedFrames > 0
                    ? tel.fps > 1 || (tel.fps === 1 && !tel.tier.startsWith("webcodecs-"))
                      ? `${tel.fps}fps`
                      : t("viewport.live", "Live")
                    : t("viewport.connectingShort", "Connecting")}
                </span>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className={ICON_BTN}
            disabled={!connected || !isLiveReady || capturing}
            onClick={() => void handleCapture()}
            title={t("viewport.screenshot", "Screenshot")}
            aria-label={t("viewport.screenshot", "Screenshot")}
          >
            <Camera size={12.5} />
          </button>
          {p.onOpenDevTools && (
            <button
              type="button"
              className={ICON_BTN}
              disabled={!isLiveReady}
              onClick={p.onOpenDevTools}
              title={t("viewport.openDevTools", "Open DevTools")}
              aria-label={t("viewport.openDevTools", "Open DevTools")}
            >
              <Code2 size={13} />
            </button>
          )}
          <button
            type="button"
            className={`hidden @[320px]:inline-flex ${ICON_BTN_BASE}${p.isWideCanvas ? " !text-wb-accent !bg-wb-accent-soft" : ""}`}
            onClick={p.onToggleWideCanvas}
            title={p.isWideCanvas ? t("viewport.restoreSplit", "Restore split view") : t("viewport.maximizeCanvas", "Maximize canvas")}
            aria-label={p.isWideCanvas ? t("viewport.restoreSplit", "Restore split view") : t("viewport.maximizeCanvas", "Maximize canvas")}
          >
            {p.isWideCanvas ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
        </form>

        <div
          className="relative overflow-hidden bg-wb-card"
          style={{
            width: fitted ? `${fitted.width}px` : "100%",
            height: fitted ? `${fitted.height}px` : "auto",
            aspectRatio: fitted ? undefined : `${aspectW} / ${aspectH}`,
          }}
        >
          {liveViewPath ? (
            viewState === "preparing" ? (
              <div
                className="absolute inset-0 z-[6] flex flex-col items-center justify-center gap-3 p-6 text-center text-wb-text transition-opacity duration-200"
                style={{ ...glassStyle, borderTop: "1px solid var(--wb-glass-rim-top)" }}
                role="status"
                aria-live="polite"
              >
                <span className="w-8 h-8 rounded-full border-2 border-wb-accent/20 border-t-wb-accent wb-hud-orbit" />
                <div className="text-[14px] font-semibold tracking-[-0.015em]">
                  {t("viewport.preparingRuntimeTitle", "Preparing remote display")}
                </div>
                <div className="text-[12px] max-w-[320px] leading-relaxed text-wb-muted">
                  {t(
                    "viewport.preparingRuntimeDesc",
                    "Downloading the lightweight display engine on first run. It will connect automatically.",
                  )}
                </div>
              </div>
            ) : viewState === "unauthorized" ? (
              <div
                className="absolute inset-0 z-[6] flex flex-col items-center justify-center gap-3 p-6 text-center text-wb-text transition-opacity duration-200"
                style={{ ...glassStyle, borderTop: "1px solid var(--wb-glass-rim-top)" }}
                role="alert"
              >
                <div className="w-10 h-10 rounded-full inline-flex items-center justify-center bg-wb-red-soft text-wb-red">
                  <Lock size={18} />
                </div>
                <div className="text-[14px] font-semibold tracking-[-0.015em]">
                  {t("viewport.unauthorizedTitle", "Sign in required")}
                </div>
                <div className="text-[12px] max-w-[320px] leading-relaxed text-wb-muted">
                  {t("viewport.unauthorizedDesc", "Your session expired. Refresh this page to sign in again.")}
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    className="wb-pill-btn is-primary is-compact active:scale-[0.97]"
                    onClick={() => window.location.reload()}
                  >
                    {t("common.refresh", "Refresh")}
                  </button>
                  <button
                    type="button"
                    className="wb-pill-btn is-compact active:scale-[0.97]"
                    onClick={retryProbe}
                  >
                    {t("common.retry", "Retry")}
                  </button>
                </div>
              </div>
            ) : viewState === "unavailable" ? (
              <div
                className="absolute inset-0 z-[6] flex flex-col items-center justify-center gap-3 p-6 text-center text-wb-text transition-opacity duration-200"
                style={{ ...glassStyle, borderTop: "1px solid var(--wb-glass-rim-top)" }}
                role="alert"
              >
                <div className="w-10 h-10 rounded-full inline-flex items-center justify-center bg-wb-red-soft text-wb-red">
                  <AlertCircle size={18} />
                </div>
                <div className="text-[14px] font-semibold tracking-[-0.015em]">
                  {t("viewport.unavailableTitle", "Remote display unavailable")}
                </div>
                <div className="text-[12px] max-w-[340px] leading-relaxed text-wb-muted break-words">
                  {sanitizedLiveError ??
                    t(
                      "viewport.unavailableDesc",
                      "The browser display stream could not be reached. Retry or check server logs.",
                    )}
                </div>
                <button
                  type="button"
                  className="wb-pill-btn is-compact active:scale-[0.97] mt-0.5"
                  onClick={retryProbe}
                >
                  {t("common.retry", "Retry")}
                </button>
              </div>
            ) : (
              <>
                <iframe
                  key={iframeEpoch}
                  ref={iframeRef}
                  src={liveViewPath}
                  title={p.device.name}
                  allow="clipboard-read; clipboard-write"
                  onLoad={() => {
                    if (liveViewPath && logicalW > 0 && logicalH > 0) {
                      syncLiveViewResolution(logicalW, logicalH, iframeRef.current);
                    }
                  }}
                  className="block w-full h-full border-0 bg-wb-card"
                />
                <VisualCueOverlay cues={cues} />
              </>
            )
          ) : (
            <LiveViewportCanvas
              device={p.device}
              variant="bare"
              onGeneration={p.onGeneration}
              onTelemetry={setTel}
              onHandleReady={handleLiveHandleReady}
            />
          )}
          {navError && (
            <div
              className="absolute inset-x-3 top-3 z-[12] flex items-center gap-2 px-3 py-1.5 rounded-[10px] border-[0.5px] border-wb-red/35 text-[11.5px] text-wb-text shadow-md"
              style={glassStyle}
              role="alert"
            >
              <AlertCircle size={13} className="text-wb-red shrink-0" />
              <span className="flex-1 min-w-0 truncate" title={navError}>{navError}</span>
              {p.onDismissNavError && (
                <button
                  type="button"
                  className="appearance-none border-0 bg-transparent text-wb-muted hover:text-wb-text cursor-pointer p-0.5 rounded"
                  aria-label={t("viewport.dismiss", "Dismiss")}
                  onClick={p.onDismissNavError}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          )}
          {isBlank && !navError && (
            <div className="absolute inset-0 z-[4] flex flex-col items-center justify-center gap-3 p-6 text-center bg-wb-card text-wb-text">
              <div className="w-12 h-12 rounded-[13px] inline-flex items-center justify-center text-white shadow-md bg-gradient-to-br from-[#3d8ffa] to-[#145cd9]">
                <Globe size={24} />
              </div>
              <div className="text-[14.5px] font-semibold">{t("viewport.browserNewTabTitle", "Open a URL to begin")}</div>
              <div className="text-[12px] max-w-[340px] leading-relaxed text-wb-muted">
                {t("viewport.browserNewTabDesc", "Type an address in the toolbar or start an AI task on the right.")}
              </div>
              <button
                type="button"
                className="appearance-none border-0 bg-transparent text-[12px] font-medium cursor-pointer px-1.5 py-0.5 text-wb-accent-text hover:underline"
                onClick={() => urlInputRef.current?.focus()}
              >
                {t("viewport.focusAddressBar", "Focus address bar")}
              </button>
            </div>
          )}
        </div>
      </div>
      {p.isAIActive && p.diveHUD && (
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex items-center justify-center">
          <div className="pointer-events-auto">{p.diveHUD}</div>
        </div>
      )}
    </div>
  );
}

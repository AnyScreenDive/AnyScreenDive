import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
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
import { buildStreamWsUrl } from "../lib/routes.ts";
import type { DeviceItemDTO } from "../store/types.ts";
import type { MediaTelemetry, NavigationMeta } from "../workers/media-worker.ts";
import { LiveStatusDot } from "./BrandLogo.tsx";
import {
  INITIAL_MEDIA_TELEMETRY,
  LiveViewportCanvas,
  VisualCueOverlay,
  useFittedFrameBox,
  type LiveViewportHandle,
  type ViewportVisualCue,
} from "./LiveViewportCanvas.tsx";
import { MacSelect } from "./ui/MacPrimitives.tsx";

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

const ICON_BTN =
  "appearance-none w-[26px] h-[26px] inline-flex items-center justify-center border-0 rounded-md bg-transparent text-wb-muted hover:text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color,color] duration-150 cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed";

const CHROME_HEADERS_H = 78;

function syncSelkiesResolution(
  liveViewPath: string,
  width: number,
  height: number,
  iframe?: HTMLIFrameElement | null,
): void {
  const evenW = Math.max(2, Math.round(width / 2) * 2);
  const evenH = Math.max(2, Math.round(height / 2) * 2);
  try {
    const resolved = new URL(liveViewPath, window.location.origin);
    const prefix = `${resolved.origin}${resolved.pathname}`.replace(/[^a-zA-Z0-9._-]/g, "_");
    window.localStorage.setItem(`${prefix}_manual_resolution`, "true");
    window.localStorage.setItem(`${prefix}_manual_width`, String(evenW));
    window.localStorage.setItem(`${prefix}_manual_height`, String(evenH));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
  try {
    iframe?.contentWindow?.postMessage(
      { type: "setManualResolution", width: evenW, height: evenH },
      window.location.origin,
    );
  } catch {
    // Ignore if iframe is not ready yet.
  }
}

export function BrowserStageCard(p: BrowserStageCardProps) {
  const { t } = useTranslation();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const handleRef = useRef<LiveViewportHandle | null>(null);
  const [tel, setTel] = useState<MediaTelemetry>(INITIAL_MEDIA_TELEMETRY);
  const [capturing, setCapturing] = useState(false);
  const [isUrlFocused, setIsUrlFocused] = useState(false);
  const [liveConnected, setLiveConnected] = useState(false);
  const [cues, setCues] = useState<ViewportVisualCue[]>([]);
  const cueSeqRef = useRef(0);
  const onGenRef = useRef(p.onGeneration);
  onGenRef.current = p.onGeneration;

  const liveViewPath =
    typeof p.device.meta?.liveViewPath === "string" && p.device.meta.liveViewPath.trim()
      ? p.device.meta.liveViewPath.trim()
      : null;
  const metaLiveState = typeof p.device.meta?.liveViewState === "string" ? p.device.meta.liveViewState : null;
  const [livePreparing, setLivePreparing] = useState(metaLiveState === "preparing");
  const [iframeEpoch, setIframeEpoch] = useState(0);

  useEffect(() => {
    setLivePreparing(metaLiveState === "preparing");
  }, [metaLiveState, liveViewPath]);

  useEffect(() => {
    if (!liveViewPath || !livePreparing) return;
    let cancelled = false;
    let timer: number | null = null;
    const probe = async () => {
      try {
        const res = await fetch(liveViewPath, { credentials: "same-origin" });
        if (cancelled) return;
        if (res.ok) {
          setLivePreparing(false);
          setIframeEpoch((n) => n + 1);
          return;
        }
        if (res.status !== 503) {
          setLivePreparing(false);
          return;
        }
      } catch {
        // Retry cleanly on next tick while runtime finishes preparing.
      }
      if (!cancelled) timer = window.setTimeout(() => void probe(), 2_000);
    };
    timer = window.setTimeout(() => void probe(), 800);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [liveViewPath, livePreparing]);

  useEffect(() => {
    if (!liveViewPath) {
      setLiveConnected(false);
      setCues([]);
      return;
    }
    let closed = false;
    let retryDelayMs = 1_000;
    let reconnectTimer: number | null = null;
    let ws: WebSocket | null = null;
    const cueTimers = new Set<number>();

    const connect = () => {
      if (closed) return;
      const socket = new WebSocket(`${buildStreamWsUrl(p.device.pluginId, p.device.id)}?mode=control`);
      ws = socket;
      socket.addEventListener("open", () => {
        if (closed || ws !== socket) return;
        retryDelayMs = 1_000;
        setLiveConnected(true);
      });
      socket.addEventListener("close", () => {
        if (ws === socket) ws = null;
        if (closed) return;
        setLiveConnected(false);
        const delay = retryDelayMs;
        retryDelayMs = Math.min(4_000, retryDelayMs * 2);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      });
      socket.addEventListener("message", (ev) => {
        if (closed || typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === "generation" && typeof msg.generation === "number") {
            onGenRef.current?.(
              msg.generation,
              typeof msg.currentUrl === "string" ? msg.currentUrl : undefined,
              {
                ...(typeof msg.navigatingUrl === "string" ? { navigatingUrl: msg.navigatingUrl } : {}),
                ...(msg.navigationState === "loading" || msg.navigationState === "idle" || msg.navigationState === "failed"
                  ? { navigationState: msg.navigationState }
                  : {}),
                ...(typeof msg.navigationError === "string" ? { navigationError: msg.navigationError } : {}),
              },
            );
          } else if (
            msg.type === "visual_cue" &&
            (msg.kind === "tap" || msg.kind === "swipe") &&
            typeof msg.nx === "number" &&
            typeof msg.ny === "number"
          ) {
            cueSeqRef.current += 1;
            const id = cueSeqRef.current;
            setCues((prev) => [
              ...prev.slice(-5),
              {
                id,
                kind: msg.kind as "tap" | "swipe",
                x: msg.nx as number,
                y: msg.ny as number,
                ...(typeof msg.nx2 === "number" ? { x2: msg.nx2 } : {}),
                ...(typeof msg.ny2 === "number" ? { y2: msg.ny2 } : {}),
              },
            ]);
            const timer = window.setTimeout(() => {
              cueTimers.delete(timer);
              setCues((prev) => prev.filter((item) => item.id !== id));
            }, msg.kind === "swipe" ? 860 : 720);
            cueTimers.add(timer);
          }
        } catch {
          // Ignore malformed control payloads.
        }
      });
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      for (const timer of cueTimers) window.clearTimeout(timer);
      cueTimers.clear();
      try { ws?.close(1000, "stage_unmount"); } catch {}
      ws = null;
    };
  }, [liveViewPath, p.device.pluginId, p.device.id]);
  const isNavLoading = p.navState?.navigationState === "loading";
  const navError = p.navState?.navigationState === "failed" ? p.navState.navigationError || t("viewport.navFailed", "Failed to open page") : null;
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

  const aspectW = tel.width > 0 ? tel.width : logicalW || 1920;
  const aspectH = tel.height > 0 ? tel.height : logicalH || 1080;
  const fitted = useFittedFrameBox(stageRef, aspectW, aspectH, 28, CHROME_HEADERS_H + 28);

  useLayoutEffect(() => {
    if (!liveViewPath || logicalW <= 0 || logicalH <= 0) return;
    syncSelkiesResolution(liveViewPath, logicalW, logicalH, iframeRef.current);
  }, [liveViewPath, logicalW, logicalH]);

  const supportsResize = p.device.capabilities.inputs.includes("resize");
  const connected = liveViewPath ? liveConnected : tel.connected;
  const trimmedUrl = (p.currentUrl || "").trim();
  const isBlank =
    !livePreparing && !isNavLoading && connected && (liveViewPath || tel.decodedFrames > 0) && trimmedUrl === "about:blank";
  const statusColor = livePreparing ? "var(--wb-accent)" : connected ? "var(--wb-green)" : "var(--wb-orange)";
  const statusLabel = livePreparing
    ? t("viewport.preparingRuntimeTitle", "Preparing remote display")
    : !connected
      ? t("viewport.connecting", "Connecting")
      : p.isAIActive
        ? t("devices.stateLeased", "In use")
        : t("devices.stateAvailable", "Available");

  const handleCapture = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      if (liveViewPath) {
        const res = await fetch(
          `/api/v1/devices/${encodeURIComponent(p.device.pluginId)}/${encodeURIComponent(p.device.id)}/screenshot`,
          { credentials: "same-origin" },
        );
        if (!res.ok) {
          p.onScreenshot(null);
          return;
        }
        const data = (await res.json()) as { dataBase64?: string; mimeType?: string };
        p.onScreenshot(data.dataBase64 ? base64ToBlob(data.dataBase64, data.mimeType ?? "image/jpeg") : null);
        return;
      }
      if (!handleRef.current) return;
      p.onScreenshot(await handleRef.current.captureScreenshot());
    } finally {
      setCapturing(false);
    }
  };

  return (
    <div ref={stageRef} className="relative w-full h-full flex flex-col items-center justify-center min-h-0 px-3.5 py-3 overflow-hidden bg-wb-canvas">
      <div
        className={`max-w-full flex flex-col rounded-[11px] overflow-hidden transition-[box-shadow,border-color] duration-200 bg-wb-card ${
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
          className="min-h-[38px] flex items-center gap-2 px-2.5 py-[5px] shrink-0 border-b-[0.5px] border-wb-sep"
          style={{
            background: "var(--wb-surface-bar)",
            backdropFilter: "var(--wb-glass-filter)",
            WebkitBackdropFilter: "var(--wb-glass-filter)",
          }}
        >
          <div className="flex items-center gap-[6px] pr-1 shrink-0" aria-hidden="true">
            <span className="w-[10px] h-[10px] rounded-full bg-[#ff5f57] border-[0.5px] border-black/10" />
            <span className="w-[10px] h-[10px] rounded-full bg-[#febc2e] border-[0.5px] border-black/10" />
            <span className="w-[10px] h-[10px] rounded-full bg-[#28c840] border-[0.5px] border-black/10" />
          </div>
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <LiveStatusDot color={statusColor} isActive={connected} />
            <span className="text-[12.5px] font-semibold truncate min-w-0" title={p.device.name}>
              {p.device.name}
            </span>
            <span className="text-[11px] whitespace-nowrap shrink-0 text-wb-muted">{statusLabel}</span>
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
                  value={currentSizeValue}
                  onValueChange={(preset) => {
                    if (preset === currentSizeValue) return;
                    const rect = stageRef.current?.getBoundingClientRect();
                    p.onResizePreset(preset, {
                      width: Math.max(640, (rect?.width ?? 1280) - 28),
                      height: Math.max(360, (rect?.height ?? 720) - CHROME_HEADERS_H - 28),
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
          className="relative h-10 flex items-center gap-1.5 px-2.5 shrink-0 border-b-[0.5px] border-wb-sep overflow-hidden"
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
            {(
              [
                ["back", t("viewport.browserBack", "Back"), !connected, <ChevronLeft key="b" size={13.5} />],
                ["forward", t("viewport.browserForward", "Forward"), !connected, <ChevronRight key="f" size={13.5} />],
                ["reload", t("viewport.browserReload", "Reload"), !connected, <RotateCw key="r" size={12} className={isNavLoading ? "animate-spin text-wb-accent" : undefined} />],
              ] as const
            ).map(([action, label, disabled, icon]) => (
              <button
                key={action}
                type="button"
                className={ICON_BTN}
                disabled={disabled}
                onClick={() => p.onAction(action)}
                title={label}
                aria-label={label}
              >
                {icon}
              </button>
            ))}
          </div>
          <div
            className={`flex-1 min-w-0 h-[26px] flex items-center gap-1.5 px-2 rounded-[7px] bg-wb-input border-[0.5px] ${
              navError ? "border-wb-red/70" : isNavLoading ? "border-wb-accent/60" : "border-wb-pill-border"
            } focus-within:border-wb-accent focus-within:ring-2 focus-within:ring-wb-accent/20 transition-colors duration-150`}
          >
            <span className="inline-flex items-center shrink-0 text-wb-muted" aria-hidden="true">
              {!connected && !livePreparing ? (
                <WifiOff size={11} className="text-wb-orange" />
              ) : displayedUrl.startsWith("https://") ? (
                <Lock size={10.5} className="text-wb-green" />
              ) : (
                <Globe size={11} />
              )}
            </span>
            <input
              ref={urlInputRef}
              className="flex-1 min-w-0 h-full border-0 outline-none bg-transparent text-[11.5px] wb-mono text-wb-text"
              placeholder={t("viewport.urlPlaceholder", "Enter URL and press Enter…")}
              value={displayedUrl}
              onFocus={() => setIsUrlFocused(true)}
              onBlur={() => setIsUrlFocused(false)}
              onChange={(e) => p.onUrlDraftChange(e.target.value)}
              spellCheck={false}
            />
            {liveViewPath ? (
              livePreparing ? null : (
                <span className="inline-flex items-center gap-1 px-1.5 py-[1.5px] rounded-full text-[10.5px] font-medium whitespace-nowrap shrink-0 wb-tabular bg-wb-subtle text-wb-muted">
                  <span className={`w-[5.5px] h-[5.5px] rounded-full ${liveConnected ? "bg-wb-green" : "bg-wb-orange"}`} />
                  <span>{liveConnected ? t("viewport.live", "Live") : t("viewport.connecting", "Connecting")}</span>
                </span>
              )
            ) : tel.decodedFrames > 0 || connected ? (
              <span className="inline-flex items-center gap-1 px-1.5 py-[1.5px] rounded-full text-[10.5px] font-medium whitespace-nowrap shrink-0 wb-tabular bg-wb-subtle text-wb-muted">
                <span className={`w-[5.5px] h-[5.5px] rounded-full ${tel.decodedFrames > 0 ? "bg-wb-green" : "bg-wb-orange"}`} />
                <span>
                  {tel.decodedFrames > 0
                    ? tel.fps > 1 || (tel.fps === 1 && !tel.tier.startsWith("webcodecs-"))
                      ? `${tel.fps}fps`
                      : t("viewport.live", "Live")
                    : t("viewport.connecting", "Connecting")}
                </span>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className={ICON_BTN}
            disabled={!connected || capturing}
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
              onClick={p.onOpenDevTools}
              title={t("viewport.openDevTools", "Open DevTools")}
              aria-label={t("viewport.openDevTools", "Open DevTools")}
            >
              <Code2 size={13} />
            </button>
          )}
          <button
            type="button"
            className={`${ICON_BTN}${p.isWideCanvas ? " !text-wb-accent !bg-wb-accent-soft" : ""}`}
            onClick={p.onToggleWideCanvas}
            title={p.isWideCanvas ? t("viewport.restoreSplit", "Restore split view") : t("viewport.maximizeCanvas", "Expand browser canvas")}
            aria-label={p.isWideCanvas ? t("viewport.restoreSplit", "Restore split view") : t("viewport.maximizeCanvas", "Expand browser canvas")}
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
            livePreparing ? (
              <div
                className="absolute inset-0 z-[6] flex flex-col items-center justify-center gap-3 p-6 text-center text-wb-text transition-opacity duration-200"
                style={{
                  background: "var(--wb-glass-bg)",
                  backdropFilter: "var(--wb-glass-filter)",
                  WebkitBackdropFilter: "var(--wb-glass-filter)",
                  borderTop: "1px solid var(--wb-glass-rim-top)",
                }}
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
                      syncSelkiesResolution(liveViewPath, logicalW, logicalH, iframeRef.current);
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
              onHandleReady={(h) => {
                handleRef.current = h;
              }}
            />
          )}
          {navError && (
            <div
              className="absolute inset-x-3 top-3 z-[12] flex items-center gap-2 px-3 py-1.5 rounded-[10px] border-[0.5px] border-wb-red/35 bg-wb-card/95 text-[11.5px] text-wb-text shadow-md backdrop-blur-md"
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
              <div className="text-[14.5px] font-semibold">{t("viewport.browserNewTabTitle", "New Tab · Browser Ready")}</div>
              <div className="text-[12px] max-w-[340px] leading-relaxed text-wb-muted">
                {t("viewport.browserNewTabDesc", "Enter a URL in the address bar above, or ask the AI assistant to open a page.")}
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

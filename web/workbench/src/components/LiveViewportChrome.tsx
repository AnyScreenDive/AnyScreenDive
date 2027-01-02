import { Camera, ChevronLeft, Circle, CornerDownLeft, Layers, RotateCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MediaTelemetry } from "../workers/media-worker.ts";
import { MacSelect, MacTooltip } from "./ui/MacPrimitives.tsx";

export const VIEWPORT_GLASS_STYLE = {
  background: "var(--wb-glass-bg)",
  backdropFilter: "var(--wb-glass-filter, blur(18px) saturate(180%))",
  WebkitBackdropFilter: "var(--wb-glass-filter, blur(18px) saturate(180%))",
} as const;

const CAP_BTN_CLS =
  "inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 motion-reduce:transition-none motion-reduce:active:scale-100 cursor-pointer disabled:opacity-50";

export interface LiveViewportTopHudProps {
  readonly compactDeviceName: string;
  readonly techDetailsTitle: string;
  readonly statusSummary: string;
  readonly telemetry: MediaTelemetry;
  readonly hasFrame: boolean;
  readonly errorText: string | null;
  readonly supportsResize: boolean;
  readonly displayW: number;
  readonly displayH: number;
  readonly dims: string;
  readonly onResizePreset: (preset: string) => void;
}

export function LiveViewportTopHud({
  compactDeviceName,
  techDetailsTitle,
  statusSummary,
  telemetry,
  hasFrame,
  errorText,
  supportsResize,
  displayW,
  displayH,
  dims,
  onResizePreset,
}: LiveViewportTopHudProps) {
  const { t } = useTranslation();
  const currentSizeValue = displayW > 0 && displayH > 0 ? `${Math.round(displayW)}x${Math.round(displayH)}` : "";
  const presetOptions = [
    { value: "1920x1080", label: t("viewport.resize1080p", "1920×1080") },
    { value: "2560x1440", label: t("viewport.resize1440p", "2560×1440") },
    ...(currentSizeValue && currentSizeValue !== "1920x1080" && currentSizeValue !== "2560x1440"
      ? [{ value: currentSizeValue, label: dims }]
      : []),
    { value: "fit", label: t("viewport.resizeFitWindow", "Fit Window") },
  ];

  return (
    <div className="w-full flex items-center justify-center gap-2 shrink-0 min-h-[26px] max-w-full">
      <div
        className="inline-flex items-center gap-1.5 h-[24px] max-w-full min-w-0 px-2.5 rounded-full text-[11px] font-medium wb-tabular border-[0.5px] border-wb-sep text-wb-muted"
        title={techDetailsTitle}
        style={{ ...VIEWPORT_GLASS_STYLE, boxShadow: "var(--wb-shadow-pill)" }}
      >
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${telemetry.connected ? "bg-wb-green" : errorText ? "bg-wb-red" : "bg-wb-orange"}`} />
        {compactDeviceName && (
          <>
            <span className="text-wb-text font-semibold truncate min-w-0 max-w-[200px]">{compactDeviceName}</span>
            <span className="opacity-45 shrink-0" aria-hidden="true">·</span>
          </>
        )}
        <span className="whitespace-nowrap shrink-0">{statusSummary}</span>
        {hasFrame && (
          <span className="opacity-70 whitespace-nowrap shrink-0">
            · {telemetry.fps > 1 || (telemetry.fps === 1 && !telemetry.tier.startsWith("webcodecs-"))
              ? `${telemetry.fps}fps`
              : t("viewport.live", "Live")}
          </span>
        )}
      </div>
      {supportsResize && (
        <MacSelect
          compact
          value={currentSizeValue || null}
          onValueChange={(preset) => {
            if (preset !== currentSizeValue) onResizePreset(preset);
          }}
          ariaLabel={t("viewport.resizeLabel", "Resolution")}
          placeholder={dims || t("viewport.resizeLabel", "Resolution")}
          options={presetOptions}
        />
      )}
    </div>
  );
}

export interface LiveViewportBottomCapsuleProps {
  readonly supportsSystemKeys: boolean;
  readonly capturing: boolean;
  readonly onSystemKey: (key: "back" | "home" | "app_switch" | "enter") => void;
  readonly onScreenshot: () => void;
  readonly onReconnect: () => void;
}

export function LiveViewportBottomCapsule({
  supportsSystemKeys,
  capturing,
  onSystemKey,
  onScreenshot,
  onReconnect,
}: LiveViewportBottomCapsuleProps) {
  const { t } = useTranslation();

  return (
    <div className="@container shrink-0 w-full flex flex-col items-center">
      <div
        className="wb-glass-capsule h-8 max-w-full px-1.5 overflow-x-auto wb-scroll-hidden"
        style={{
          ...VIEWPORT_GLASS_STYLE,
          boxShadow: "inset 0 0.5px 0 var(--wb-glass-rim-top), var(--wb-shadow-glass)",
        }}
      >
        {supportsSystemKeys && (
          <>
            <MacTooltip content={t("viewport.backKey", "Back")}>
              <button type="button" aria-label={t("viewport.backKey", "Back")} className={CAP_BTN_CLS} onClick={() => onSystemKey("back")}>
                <ChevronLeft size={12} />
                <span className="hidden @[410px]:inline">{t("viewport.backKey", "Back")}</span>
              </button>
            </MacTooltip>
            <MacTooltip content={t("viewport.homeKey", "Home")}>
              <button type="button" aria-label={t("viewport.homeKey", "Home")} className={CAP_BTN_CLS} onClick={() => onSystemKey("home")}>
                <Circle size={10} />
                <span className="hidden @[410px]:inline">{t("viewport.homeKey", "Home")}</span>
              </button>
            </MacTooltip>
            <MacTooltip content={t("viewport.appSwitchKey", "Recents")}>
              <button type="button" aria-label={t("viewport.appSwitchKey", "Recents")} className={CAP_BTN_CLS} onClick={() => onSystemKey("app_switch")}>
                <Layers size={11.5} />
                <span className="hidden @[410px]:inline">{t("viewport.appSwitchKey", "Recents")}</span>
              </button>
            </MacTooltip>
            <MacTooltip content={t("viewport.enterKey", "Enter")}>
              <button type="button" aria-label={t("viewport.enterKey", "Enter")} className={CAP_BTN_CLS} onClick={() => onSystemKey("enter")}>
                <CornerDownLeft size={11.5} />
                <span className="hidden @[410px]:inline">{t("viewport.enterKey", "Enter")}</span>
              </button>
            </MacTooltip>
            <span className="w-px h-3.5 bg-wb-sep mx-0.5 shrink-0" aria-hidden="true" />
          </>
        )}
        <MacTooltip content={t("viewport.screenshot", "Screenshot")}>
          <button type="button" aria-label={t("viewport.screenshot", "Screenshot")} className={CAP_BTN_CLS} disabled={capturing} onClick={onScreenshot}>
            <Camera size={12} />
            <span className="hidden @[410px]:inline">{capturing ? t("viewport.capturing", "Saving…") : t("viewport.screenshot", "Screenshot")}</span>
          </button>
        </MacTooltip>
        <MacTooltip content={t("viewport.reconnect", "Reconnect")}>
          <button type="button" aria-label={t("viewport.reconnect", "Reconnect")} className={CAP_BTN_CLS} onClick={onReconnect}>
            <RotateCw size={11.5} />
            <span className="hidden @[410px]:inline">{t("viewport.reconnect", "Reconnect")}</span>
          </button>
        </MacTooltip>
      </div>
    </div>
  );
}

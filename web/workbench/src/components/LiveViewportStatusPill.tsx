import { RotateCw, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { WorkerStreamStatus } from "../workers/media-worker.ts";

const GLASS_CAPSULE_STYLE = {
  background: "var(--wb-glass-bg)",
  backdropFilter: "var(--wb-glass-filter, blur(18px) saturate(180%))",
  WebkitBackdropFilter: "var(--wb-glass-filter, blur(18px) saturate(180%))",
  boxShadow: "inset 0 1px 0 var(--wb-glass-rim-top), var(--wb-shadow-pill)",
} as const;

export interface LiveViewportStatusPillProps {
  readonly status: WorkerStreamStatus | null;
  readonly errorText: string | null;
  readonly connected: boolean;
  readonly hasRenderedFrame: boolean;
  readonly onRefresh: () => void;
  readonly onReconnect: () => void;
}

export function LiveViewportStatusPill({
  status,
  errorText,
  connected,
  hasRenderedFrame,
  onRefresh,
  onReconnect,
}: LiveViewportStatusPillProps) {
  const { t } = useTranslation();

  if (!hasRenderedFrame) {
    const isProtected = status === "protected_screen";
    const isError = Boolean(errorText) || isProtected;
    const label = isProtected
      ? t("viewport.protectedScreen", "Protected screen — capture blocked by app")
      : (errorText ??
        (connected
          ? t("viewport.waitingFirstFrame", "Waiting for first frame")
          : t("viewport.connecting", "Connecting")));

    return (
      <div
        className="absolute inset-0 flex flex-col items-center justify-center px-4 text-center pointer-events-none bg-wb-canvas"
        role="status"
        aria-live="polite"
      >
        <div
          className={`inline-flex items-center justify-center text-[12px] font-medium text-wb-text border border-wb-sep ${
            isError
              ? "flex-col gap-2.5 px-4 py-3 rounded-[14px] max-w-[90%]"
              : "gap-2 px-3.5 py-2 rounded-full max-w-[90%]"
          }`}
          style={GLASS_CAPSULE_STYLE}
        >
          {isProtected ? (
            <ShieldAlert size={16} className="text-wb-orange shrink-0" aria-hidden="true" />
          ) : !errorText ? (
            <span
              className="w-4 h-4 rounded-full border-2 border-wb-text/15 border-t-wb-accent animate-spin motion-reduce:animate-none shrink-0"
              aria-hidden="true"
            />
          ) : null}
          <span
            className={
              isProtected
                ? "text-wb-text break-words leading-snug"
                : errorText
                  ? "text-wb-red break-words leading-snug"
                  : "truncate"
            }
          >
            {label}
          </span>
          {isError && (
            <button
              type="button"
              className="pointer-events-auto wb-pill-btn is-compact active:scale-[0.97] transition-transform duration-100 motion-reduce:transition-none motion-reduce:active:scale-100"
              onClick={onReconnect}
            >
              {isProtected ? t("viewport.requestRefresh", "Refresh") : t("viewport.reconnect", "Reconnect")}
            </button>
          )}
        </div>
      </div>
    );
  }

  const effectiveStatus: WorkerStreamStatus | "error" | null =
    status ?? (!connected ? "reconnecting" : errorText ? "error" : null);
  if (!effectiveStatus) return null;

  const label =
    effectiveStatus === "protected_screen"
      ? t("viewport.protectedScreen", "Protected screen — capture blocked by app")
      : effectiveStatus === "reconnecting"
        ? t("viewport.reconnecting", "Reconnecting stream…")
        : effectiveStatus === "decode_stalled"
          ? t("viewport.decodeStalled", "Stream stalled — requesting refresh…")
          : (errorText ?? t("viewport.reconnecting", "Reconnecting stream…"));

  const dotClass =
    effectiveStatus === "error"
      ? "bg-wb-red"
      : "bg-wb-orange animate-pulse motion-reduce:animate-none";

  return (
    <div
      className="pointer-events-none absolute inset-x-3 top-2.5 z-[14] flex justify-center"
      role="status"
      aria-live="polite"
    >
      <div
        className="pointer-events-auto inline-flex items-center gap-2 max-w-full min-w-0 pl-2.5 pr-1.5 py-1 rounded-full border border-wb-sep text-[11.5px] font-medium tracking-[0.005em] text-wb-text transition-[opacity,transform] duration-150 motion-reduce:transition-none"
        style={GLASS_CAPSULE_STYLE}
      >
        {effectiveStatus === "protected_screen" ? (
          <ShieldAlert size={13} className="text-wb-orange shrink-0" aria-hidden="true" />
        ) : effectiveStatus === "decode_stalled" ? (
          <span
            className="w-3 h-3 rounded-full border-[1.75px] border-wb-orange/30 border-t-wb-orange animate-spin motion-reduce:animate-none shrink-0"
            aria-hidden="true"
          />
        ) : (
          <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} aria-hidden="true" />
        )}
        <span className="truncate min-w-0" title={label}>
          {label}
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-wb-sep/80 bg-wb-hover/80 hover:bg-wb-hover text-[11px] font-semibold text-wb-text whitespace-nowrap shrink-0 cursor-pointer active:scale-[0.96] transition-[transform,background-color] duration-100 motion-reduce:transition-none motion-reduce:active:scale-100"
          onClick={effectiveStatus === "reconnecting" || effectiveStatus === "error" || effectiveStatus === "protected_screen" ? onReconnect : onRefresh}
        >
          <RotateCw size={10.5} aria-hidden="true" />
          <span>{t("viewport.requestRefresh", "Refresh")}</span>
        </button>
      </div>
    </div>
  );
}

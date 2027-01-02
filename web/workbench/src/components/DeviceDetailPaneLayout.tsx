import type { KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { MAX_SPLIT_RATIO, MIN_SPLIT_RATIO } from "./useDeviceSplitResize.ts";

export interface DeviceDetailPaneLayoutProps {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly browserSplitRatio: number;
  readonly isDraggingSplit: boolean;
  readonly workspaceAriaLabel: string;
  readonly onStartSplitDrag: (e: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onDividerKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  readonly leftPane: ReactNode;
  readonly rightPane: ReactNode;
  readonly modal?: ReactNode;
}

export function DeviceDetailPaneLayout({
  containerRef,
  browserSplitRatio,
  isDraggingSplit,
  workspaceAriaLabel,
  onStartSplitDrag,
  onDividerKeyDown,
  leftPane,
  rightPane,
  modal,
}: DeviceDetailPaneLayoutProps) {
  const { t } = useTranslation();

  return (
    <div
      ref={containerRef}
      className={`wb-detail-layout relative flex-1 min-h-0 flex overflow-hidden bg-wb-canvas${
        isDraggingSplit ? " select-none cursor-col-resize" : ""
      }`}
    >
      <div
        className={`wb-detail-stage-pane${isDraggingSplit ? " select-none" : ""}`}
        style={{
          width: `${Math.round(browserSplitRatio * 100)}%`,
          pointerEvents: isDraggingSplit ? "none" : undefined,
        }}
      >
        {leftPane}
      </div>

      <div
        className={`wb-split-divider${isDraggingSplit ? " is-dragging" : ""}`}
        onPointerDown={onStartSplitDrag}
        onKeyDown={onDividerKeyDown}
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t("viewport.resizeSplitPane", "Resize viewport and workspace")}
        aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
        aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
        aria-valuenow={Math.round(browserSplitRatio * 100)}
      />

      <section
        className={`wb-right-workspace flex-1 min-h-0 flex flex-col bg-wb-card overflow-hidden${
          isDraggingSplit ? " select-none" : ""
        }`}
        style={{ pointerEvents: isDraggingSplit ? "none" : undefined }}
        aria-label={workspaceAriaLabel}
      >
        {rightPane}
      </section>

      {isDraggingSplit && (
        <div
          className="absolute inset-0 z-50 cursor-col-resize select-none"
          aria-hidden="true"
        />
      )}

      {modal}
    </div>
  );
}

export function readInitialSessionIdFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const queryIdx = window.location.hash.indexOf("?");
  if (queryIdx < 0) return null;
  const sid = new URLSearchParams(window.location.hash.slice(queryIdx + 1)).get("sessionId");
  return sid && sid.trim() ? sid.trim() : null;
}

export function updateHashSessionId(pluginId: string, deviceId: string, sessionId: string | null): void {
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

export function isSafeDevToolsUrl(raw: string): boolean {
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

export function cleanUrlDraft(raw: string): string {
  return raw.trim().toLowerCase() === "about:blank" ? "" : raw;
}

export function readCommittedToolUrl(res: unknown): string {
  const data = res && typeof res === "object" ? (res as { data?: unknown }).data : null;
  if (!data || typeof data !== "object") return "";
  const rec = data as { url?: unknown; currentUrl?: unknown };
  for (const value of [rec.url, rec.currentUrl]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

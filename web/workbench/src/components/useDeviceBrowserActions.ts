import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { computeFitWindowSize } from "../lib/input-codec.ts";
import { coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO } from "../store/types.ts";
import type { NavigationMeta } from "../workers/media-worker.ts";
import type { BrowserStageAction } from "./BrowserStageCard.tsx";
import {
  cleanUrlDraft,
  isSafeDevToolsUrl,
  readCommittedToolUrl,
} from "./DeviceDetailPaneLayout.tsx";

export interface UseDeviceBrowserActionsOptions {
  readonly device: DeviceItemDTO | null;
  readonly generation: number | null;
  readonly currentUrl: string;
  readonly setCurrentUrl: (next: string) => void;
  readonly refreshDevicesAndPlugins: () => Promise<void>;
  readonly addToast: (kind: "info" | "success" | "error", message: string) => void;
  readonly onRequestRemove: () => void;
}

export function useDeviceBrowserActions({
  device,
  generation,
  currentUrl,
  setCurrentUrl,
  refreshDevicesAndPlugins,
  addToast,
  onRequestRemove,
}: UseDeviceBrowserActionsOptions) {
  const { t } = useTranslation();
  const [urlDraft, setUrlDraft] = useState<string>("");
  const [navState, setNavState] = useState<NavigationMeta | null>(null);
  const [resizingPreset, setResizingPreset] = useState(false);

  const urlFocusedRef = useRef(false);
  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const navSeqRef = useRef(0);
  const resizeInFlightRef = useRef(false);
  const queuedResizeRef = useRef<{ preset: string; rect: { width: number; height: number } } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (urlFocusedRef.current) return;
    setUrlDraft(cleanUrlDraft(currentUrl));
  }, [currentUrl]);

  const handleUrlFocusChange = useCallback((focused: boolean) => {
    urlFocusedRef.current = focused;
    if (!focused) setUrlDraft(cleanUrlDraft(currentUrlRef.current));
  }, []);

  const bumpNavSeq = useCallback(() => {
    navSeqRef.current += 1;
  }, []);

  const dismissNavError = useCallback(() => {
    setNavState((prev) => (prev?.navigationState === "failed" ? { navigationState: "idle" } : prev));
  }, []);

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
        const errRec = res as { error?: string; summary?: string };
        setNavState({
          navigationState: "failed",
          navigatingUrl: normalized,
          navigationError: errRec.error ?? errRec.summary ?? t("viewport.navFailed", "Failed to open page"),
        });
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

  const handleNavigate = (e: FormEvent) => {
    e.preventDefault();
    void navigateUrl(urlDraft);
  };

  const handleBrowserAction = (action: BrowserStageAction) => {
    if (!device) return;
    if (action === "delete") {
      onRequestRemove();
      return;
    }
    const runNavigationTool = (toolName: "navigate" | "back" | "forward", args: Record<string, unknown>) => {
      const seq = ++navSeqRef.current;
      setNavState({
        navigationState: "loading",
        ...(action === "reload" && currentUrlRef.current ? { navigatingUrl: currentUrlRef.current } : {}),
      });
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
    if (action === "reload") runNavigationTool("navigate", { reload: true });
    else if (action === "back") runNavigationTool("back", {});
    else runNavigationTool("forward", {});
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
        if (queued && mountedRef.current) void run(queued.preset, queued.rect);
        else if (mountedRef.current) setResizingPreset(false);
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

  const devtoolsPath =
    typeof device?.meta?.devtoolsPath === "string" && device.meta.devtoolsPath.trim()
      ? device.meta.devtoolsPath.trim()
      : null;

  const handleOpenDevTools = devtoolsPath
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
    : undefined;

  return {
    urlDraft,
    setUrlDraft,
    navState,
    setNavState,
    resizingPreset,
    handleUrlFocusChange,
    bumpNavSeq,
    dismissNavError,
    handleNavigate,
    handleBrowserAction,
    handleBrowserResize,
    handleSaveScreenshot,
    handleOpenDevTools,
  };
}

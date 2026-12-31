import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, RotateCcw, ShieldAlert, WifiOff, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Toaster } from "sonner";
import { ChatApp } from "./chat/App.tsx";
import { AddDeviceModal } from "./components/AddDeviceModal.tsx";
import { AuthLoginScreen } from "./components/AuthLoginScreen.tsx";
import { ChatHistory } from "./components/ChatHistory.tsx";
import { DeviceDetail } from "./components/DeviceDetail.tsx";
import { DevicesHome } from "./components/DevicesHome.tsx";
import { LlmOnboardingModal } from "./components/LlmOnboardingModal.tsx";
import { LogDrawer } from "./components/LogDrawer.tsx";
import { ReportHistory } from "./components/ReportHistory.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { SkillCenter } from "./components/SkillCenter.tsx";
import { MacTooltipProvider } from "./components/ui/MacPrimitives.tsx";
import { WorkbenchExtensionProvider } from "./extensions/context.tsx";
import type { WorkbenchAuthContext, WorkbenchContext, WorkbenchExtensionPack } from "./extensions/types.ts";
import { applyI18nOverrides, hasExplicitLocalePreference, type SupportedLocale } from "./i18n/index.ts";
import {
  buildSetupGuideUrl,
  consumeCertQueryMarker,
  dismissCertBypassBanner,
  shouldShowCertBypassBanner,
  subscribeCertBypassChange,
} from "./lib/certSetup.ts";
import { ControlEventSubscriber } from "./store/apiClient.ts";
import { canUseLlm } from "./store/llmProvider.ts";
import { setCustomControlEventHandler, useWorkbenchStore } from "./store/workbenchStore.ts";

class RouteErrorBoundary extends Component<
  { resetKey: string; children: ReactNode; retryLabel: string; titleLabel: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[RouteErrorBoundary]", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div className="wb-card max-w-[440px] w-full p-5 flex flex-col gap-3 !border-wb-red-border">
          <div className="flex items-center gap-2 text-wb-red font-semibold text-[14px]">
            <AlertTriangle size={16} />
            <span>{this.props.titleLabel}</span>
          </div>
          <p className="m-0 text-[12px] text-wb-muted wb-mono break-words">{this.state.error.message}</p>
          <div>
            <button type="button" className="wb-pill-btn is-primary is-compact" onClick={() => this.setState({ error: null })}>
              <RotateCcw size={12} />
              <span>{this.props.retryLabel}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function readHashOrSearchParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  const hashQuery = window.location.hash.split("?")[1] ?? "";
  return new URLSearchParams(hashQuery).get(name) ?? new URLSearchParams(window.location.search).get(name);
}

export interface WorkbenchAppProps {
  readonly extension?: WorkbenchExtensionPack;
  readonly defaultLocale?: SupportedLocale;
}

export function App({ extension, defaultLocale }: WorkbenchAppProps = {}) {
  const { t } = useTranslation();
  const {
    route,
    hydrated,
    authRequired,
    tlsEnabled,
    tlsTier,
    caAvailable,
    caCertUrl,
    caFingerprintSha256,
    passwordConfigured,
    setupRequired,
    authExtensions,
    resolvedTheme,
    language,
    logDrawerOpen,
    capabilities,
    plugins,
    skills,
    hydrateInitial,
    refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettingsAndStorage,
    setRouteFromHash,
    setThemePref,
    setLanguage,
    syncSystemTheme,
    toggleLogDrawer,
    setWsConnected,
    applyControlEventBatch,
    openAddDeviceModal,
    addToast,
    navigate,
    openSettingsToSection,
    settings,
    llmHealth,
    llmHealthDismissed,
    llmOnboardingDismissed,
    refreshLlmHealth,
    dismissLlmHealthBanner,
    devices,
  } = useWorkbenchStore();

  useEffect(() => {
    applyI18nOverrides(extension?.i18nOverrides);
  }, [extension?.i18nOverrides]);

  const effectiveDefaultLocale = defaultLocale ?? extension?.defaultLocale;
  useEffect(() => {
    if (effectiveDefaultLocale && !hasExplicitLocalePreference()) {
      setLanguage(effectiveDefaultLocale);
    }
  }, [effectiveDefaultLocale, setLanguage]);

  useEffect(() => {
    if (!extension?.onExtensionControlEvent) return;
    return setCustomControlEventHandler(extension.onExtensionControlEvent);
  }, [extension?.onExtensionControlEvent]);

  const [embedInsertToken, setEmbedInsertToken] = useState<{ id: number; text: string } | null>(null);
  const [embedMode, setEmbedMode] = useState(() => readHashOrSearchParam("embed") === "1");

  const hadConnectedRef = useRef(false);
  const healthCheckedRef = useRef(false);
  const [wsDisconnected, setWsDisconnected] = useState(false);
  const [, setCertBannerTick] = useState(0);

  useEffect(() => {
    consumeCertQueryMarker(window);
    return subscribeCertBypassChange(() => setCertBannerTick((n) => n + 1));
  }, []);

  useEffect(() => {
    void hydrateInitial();
  }, [hydrateInitial]);

  useEffect(() => {
    if (!hydrated || authRequired) {
      hadConnectedRef.current = false;
      setWsConnected(false);
      setWsDisconnected(false);
      return;
    }
    const sub = new ControlEventSubscriber(applyControlEventBatch, (connected, reconnected) => {
      setWsConnected(connected);
      if (connected) {
        hadConnectedRef.current = true;
        setWsDisconnected(false);
        if (reconnected) void refreshDevicesAndPlugins();
      } else if (hadConnectedRef.current) {
        setWsDisconnected(true);
      }
    });
    sub.connect();
    return () => sub.disconnect();
  }, [hydrated, authRequired, refreshDevicesAndPlugins, applyControlEventBatch, setWsConnected]);

  useEffect(() => {
    if (!hydrated || authRequired || !settings) {
      healthCheckedRef.current = false;
      return;
    }
    if (canUseLlm(settings.llm) && !healthCheckedRef.current) {
      healthCheckedRef.current = true;
      void refreshLlmHealth();
    }
  }, [hydrated, authRequired, settings, refreshLlmHealth]);

  useEffect(() => {
    const syncUrlParams = () => {
      setEmbedMode(readHashOrSearchParam("embed") === "1");
      const themeParam = readHashOrSearchParam("theme");
      if (themeParam === "light" || themeParam === "dark" || themeParam === "system") {
        setThemePref(themeParam);
      }
    };
    syncUrlParams();
    const onHash = () => {
      setRouteFromHash(window.location.hash);
      syncUrlParams();
    };
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        toggleLogDrawer();
      }
    };
    const onChatToast = (e: Event) => {
      const detail = (e as CustomEvent<{ level?: "info" | "success" | "error"; message?: string }>).detail;
      if (detail?.message) addToast(detail.level ?? "info", detail.message);
    };
    const onOpenSettings = () => openSettingsToSection("settings-llm");
    const onHostMessage = (e: MessageEvent) => {
      const data = e.data && typeof e.data === "object" ? (e.data as { type?: string; theme?: string; text?: string }) : null;
      if (!data?.type) return;
      if (data.type === "asd:set-theme" && (data.theme === "light" || data.theme === "dark" || data.theme === "system")) {
        setThemePref(data.theme);
      } else if (data.type === "asd:insert-composer-text" && typeof data.text === "string" && data.text.trim()) {
        setEmbedInsertToken((prev) => ({ id: (prev?.id ?? 0) + 1, text: data.text! }));
      }
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    window.addEventListener("keydown", onKey);
    window.addEventListener("anyscreendive:chat-toast", onChatToast);
    window.addEventListener("anyscreendive:open-settings", onOpenSettings);
    window.addEventListener("message", onHostMessage);
    mq?.addEventListener("change", syncSystemTheme);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("anyscreendive:chat-toast", onChatToast);
      window.removeEventListener("anyscreendive:open-settings", onOpenSettings);
      window.removeEventListener("message", onHostMessage);
      mq?.removeEventListener("change", syncSystemTheme);
    };
  }, [setRouteFromHash, setThemePref, syncSystemTheme, toggleLogDrawer, addToast, navigate, openSettingsToSection]);

  const showSidebar = !embedMode && route.page !== "device" && route.page !== "chat" && route.page !== "logs";
  const showLogDrawer = !embedMode && route.page !== "logs";
  const showCertBypassBanner = shouldShowCertBypassBanner({ tlsTier, caAvailable, embedMode });
  const llmConfigured = Boolean(settings && canUseLlm(settings.llm));
  const showOnboardingModal = Boolean(
    hydrated && !authRequired && settings && !llmConfigured && !llmOnboardingDismissed && !embedMode,
  );
  const unreachableHost =
    llmHealth?.pi.status === "unreachable"
      ? llmHealth.pi.host || "endpoint"
      : llmHealth?.skydive.status === "unreachable"
        ? llmHealth.skydive.host || "endpoint"
        : "";
  const showLlmUnreachableBanner = Boolean(
    !embedMode && llmConfigured && !llmHealthDismissed && unreachableHost,
  );
  const setupGuideUrl =
    typeof window !== "undefined" ? buildSetupGuideUrl(window.location) : "http://127.0.0.1/setup";

  const wbCtx: WorkbenchContext = {
    route,
    capabilities,
    plugins,
    devices,
    skills,
    settings,
    language,
    resolvedTheme,
    navigate,
    refreshDevices: refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettings: refreshSettingsAndStorage,
    openAddDeviceModal,
    addToast,
  };

  const authCtx: WorkbenchAuthContext = {
    authenticated: !authRequired,
    authRequired,
    setupRequired,
    passwordConfigured,
    tlsEnabled,
    tlsTier,
    caAvailable,
    caCertUrl,
    caFingerprintSha256,
    extensions: authExtensions,
    refreshAuth: hydrateInitial,
  };

  if (!hydrated) {
    return <div className="wb-shell items-center justify-center bg-wb-canvas" aria-busy="true" />;
  }

  if (authRequired) {
    const customAuthGate = extension?.renderAuthGate?.(authCtx);
    return (
      <WorkbenchExtensionProvider extension={extension}>
        <MacTooltipProvider delay={420}>
          {customAuthGate ?? <AuthLoginScreen />}
          <Toaster
            position="bottom-right"
            theme={resolvedTheme}
            offset={{ bottom: 20, right: 16 }}
            gap={8}
            duration={3400}
            icons={{
              success: <CheckCircle2 size={14} className="text-wb-green" />,
              error: <AlertTriangle size={14} className="text-wb-red" />,
              info: <Info size={14} className="text-wb-accent" />,
            }}
            toastOptions={{ unstyled: true, className: "wb-toast-item wb-glass-capsule" }}
          />
        </MacTooltipProvider>
      </WorkbenchExtensionProvider>
    );
  }

  const postAuthGate = extension?.renderAuthGate?.(authCtx) ?? null;

  return (
    <WorkbenchExtensionProvider extension={extension}>
    <MacTooltipProvider delay={420}>
      <div className="wb-shell" data-hydrated={hydrated ? "true" : "false"}>
        {showSidebar && <Sidebar />}
        <main className="flex-1 min-w-0 flex flex-col h-full relative bg-wb-canvas">
          {showCertBypassBanner && (
            <div
              role="status"
              className="flex items-center justify-center gap-2.5 px-3 py-1.5 text-[12px] shrink-0 text-wb-text bg-wb-orange-soft border-b-[0.5px] border-wb-sep"
            >
              <ShieldAlert size={13} className="text-wb-orange shrink-0" />
              <span className="truncate">{t("auth.bypassBannerText")}</span>
              <a
                href={setupGuideUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-wb-accent-text hover:underline shrink-0 whitespace-nowrap"
              >
                {t("auth.bypassBannerAction")}
              </a>
              <button
                type="button"
                aria-label={t("auth.bypassBannerDismiss")}
                className="appearance-none border-0 bg-transparent p-0.5 rounded text-wb-muted hover:text-wb-text cursor-pointer inline-flex items-center shrink-0"
                onClick={() => dismissCertBypassBanner()}
              >
                <X size={13} />
              </button>
            </div>
          )}
          {showLlmUnreachableBanner && (
            <div
              role="status"
              data-testid="llm-health-banner"
              className="flex items-center justify-center gap-2.5 px-3 py-1.5 text-[12px] shrink-0 text-wb-text bg-wb-red-soft border-b-[0.5px] border-wb-red-border"
            >
              <AlertTriangle size={13} className="text-wb-red shrink-0" />
              <span className="truncate">{t("llm.healthBannerUnreachable", { host: unreachableHost })}</span>
              <button
                type="button"
                className="appearance-none border-0 bg-transparent p-0 font-medium text-wb-accent-text hover:underline cursor-pointer shrink-0 whitespace-nowrap"
                onClick={() => openSettingsToSection("settings-llm")}
              >
                {t("llm.healthBannerAction")}
              </button>
              <button
                type="button"
                aria-label={t("auth.bypassBannerDismiss")}
                className="appearance-none border-0 bg-transparent p-0.5 rounded text-wb-muted hover:text-wb-text cursor-pointer inline-flex items-center shrink-0"
                onClick={() => dismissLlmHealthBanner()}
              >
                <X size={13} />
              </button>
            </div>
          )}
          {wsDisconnected && (
            <div
              role="status"
              className="flex items-center justify-center gap-1.5 px-3 py-1 text-[11.5px] font-medium shrink-0 text-wb-orange bg-wb-orange-soft border-b-[0.5px] border-wb-sep"
            >
              <WifiOff size={12.5} />
              <span>{t("common.disconnectedBanner")}</span>
            </div>
          )}
          <div className="flex-1 min-h-0 relative flex flex-col overflow-hidden">
            <RouteErrorBoundary
              resetKey={route.page === "device" ? `${route.page}:${route.pluginId}:${route.deviceId}` : route.page}
              titleLabel={t("common.pageErrorTitle", "This view ran into an error")}
              retryLabel={t("common.retry")}
            >
              {route.page === "devices" && <DevicesHome />}
              {route.page === "device" && (
                <DeviceDetail
                  key={`${route.pluginId}:${route.deviceId}`}
                  pluginId={route.pluginId}
                  deviceId={route.deviceId}
                  initialSessionId={route.sessionId}
                />
              )}
              {route.page === "chat" && (
                <ChatApp
                  pluginId={route.pluginId}
                  deviceId={route.deviceId}
                  device={
                    devices.find((d) => d.pluginId === route.pluginId && d.id === route.deviceId) ?? {
                      pluginId: route.pluginId,
                      id: route.deviceId,
                      name: route.deviceId,
                      platform: route.pluginId.includes("chrome") ? "web" : route.pluginId.includes("vnc") ? "desktop" : "android",
                      state: "available",
                      capabilities: { platform: "desktop", codecs: [], inputs: [], nativeWidth: 0, nativeHeight: 0 },
                    }
                  }
                  sessionId={route.sessionId}
                  skillInsertToken={embedInsertToken}
                  className="flex-1 min-h-0"
                />
              )}
              {route.page === "logs" && <LogDrawer standalone />}
              {route.page === "history" && <ChatHistory initialSessionId={route.sessionId} />}
              {route.page === "skills" && <SkillCenter />}
              {route.page === "reports" && <ReportHistory initialReportId={route.reportId} />}
              {route.page === "settings" && <SettingsView />}
            </RouteErrorBoundary>
          </div>
          {showLogDrawer && <LogDrawer />}
        </main>
        <AddDeviceModal />
        <LlmOnboardingModal open={showOnboardingModal} />
        {postAuthGate}
        {extension?.renderGlobalOverlays?.(wbCtx)}
        <Toaster
          position={route.page === "device" || route.page === "chat" ? "top-right" : "bottom-right"}
          theme={resolvedTheme}
          offset={
            route.page === "device" || route.page === "chat"
              ? { top: (showLlmUnreachableBanner ? 34 : 0) + (showCertBypassBanner ? 34 : 0) + 54, right: 16 }
              : { bottom: logDrawerOpen ? 200 : 42, right: 16 }
          }
          gap={8}
          duration={3400}
          icons={{
            success: <CheckCircle2 size={14} className="text-wb-green" />,
            error: <AlertTriangle size={14} className="text-wb-red" />,
            info: <Info size={14} className="text-wb-accent" />,
          }}
          toastOptions={{ unstyled: true, className: "wb-toast-item wb-glass-capsule" }}
        />
      </div>
    </MacTooltipProvider>
    </WorkbenchExtensionProvider>
  );
}

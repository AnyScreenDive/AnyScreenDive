import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, RotateCcw, WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Toaster } from "sonner";
import { AddDeviceModal } from "./components/AddDeviceModal.tsx";
import { ChatHistory } from "./components/ChatHistory.tsx";
import { DeviceDetail } from "./components/DeviceDetail.tsx";
import { DevicesHome } from "./components/DevicesHome.tsx";
import { LogDrawer } from "./components/LogDrawer.tsx";
import { ReportHistory } from "./components/ReportHistory.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { SkillCenter } from "./components/SkillCenter.tsx";
import { MacTooltipProvider } from "./components/ui/MacPrimitives.tsx";
import { ControlEventSubscriber } from "./store/apiClient.ts";
import { useWorkbenchStore } from "./store/workbenchStore.ts";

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

export function App() {
  const { t } = useTranslation();
  const {
    route,
    hydrated,
    resolvedTheme,
    logDrawerOpen,
    hydrateInitial,
    refreshDevicesAndPlugins,
    setRouteFromHash,
    syncSystemTheme,
    toggleLogDrawer,
    setWsConnected,
    applyControlEventBatch,
    addToast,
    navigate,
  } = useWorkbenchStore();

  const hadConnectedRef = useRef(false);
  const [wsDisconnected, setWsDisconnected] = useState(false);

  useEffect(() => {
    void hydrateInitial();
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
  }, [hydrateInitial, refreshDevicesAndPlugins, applyControlEventBatch, setWsConnected]);

  useEffect(() => {
    const onHash = () => setRouteFromHash(window.location.hash);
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
    const onOpenSettings = () => navigate({ page: "settings" });
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    window.addEventListener("keydown", onKey);
    window.addEventListener("anyscreendive:chat-toast", onChatToast);
    window.addEventListener("anyscreendive:open-settings", onOpenSettings);
    mq?.addEventListener("change", syncSystemTheme);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("anyscreendive:chat-toast", onChatToast);
      window.removeEventListener("anyscreendive:open-settings", onOpenSettings);
      mq?.removeEventListener("change", syncSystemTheme);
    };
  }, [setRouteFromHash, syncSystemTheme, toggleLogDrawer, addToast, navigate]);

  const showSidebar = route.page !== "device";

  return (
    <MacTooltipProvider delay={420}>
      <div className="wb-shell" data-hydrated={hydrated ? "true" : "false"}>
        {showSidebar && <Sidebar />}
        <main className="flex-1 min-w-0 flex flex-col h-full relative bg-wb-canvas">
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
              {route.page === "history" && <ChatHistory initialSessionId={route.sessionId} />}
              {route.page === "skills" && <SkillCenter />}
              {route.page === "reports" && <ReportHistory initialReportId={route.reportId} />}
              {route.page === "settings" && <SettingsView />}
            </RouteErrorBoundary>
          </div>
          {showSidebar && <LogDrawer />}
        </main>
        <AddDeviceModal />
        <Toaster
          position="bottom-right"
          theme={resolvedTheme}
          offset={{ bottom: logDrawerOpen ? 200 : 42, right: 16 }}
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
  );
}

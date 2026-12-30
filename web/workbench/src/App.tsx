import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Info, WifiOff } from "lucide-react";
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
import { MacTooltipProvider } from "./components/ui/MacPrimitives.tsx";
import { ControlEventSubscriber } from "./store/apiClient.ts";
import { useWorkbenchStore } from "./store/workbenchStore.ts";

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
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    window.addEventListener("keydown", onKey);
    mq?.addEventListener("change", syncSystemTheme);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
      window.removeEventListener("keydown", onKey);
      mq?.removeEventListener("change", syncSystemTheme);
    };
  }, [setRouteFromHash, syncSystemTheme, toggleLogDrawer]);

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
            {route.page === "devices" && <DevicesHome />}
            {route.page === "device" && (
              <DeviceDetail key={`${route.pluginId}:${route.deviceId}`} pluginId={route.pluginId} deviceId={route.deviceId} />
            )}
            {route.page === "history" && <ChatHistory initialSessionId={route.sessionId} />}
            {route.page === "reports" && <ReportHistory initialReportId={route.reportId} />}
            {route.page === "settings" && <SettingsView />}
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

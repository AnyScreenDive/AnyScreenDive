import { toast } from "sonner";
import { create } from "zustand";
import { getAppLanguage, setAppLanguage, type SupportedLocale } from "../i18n/index.ts";
import { formatHashRoute, parseHashRoute, type WorkbenchRoute } from "../lib/routes.ts";
import { coreApi } from "./apiClient.ts";
import type {
  CapabilitiesDTO,
  ControlEventDTO,
  DeviceItemDTO,
  LogEntryDTO,
  PluginManifestDTO,
  StorageQuotaDTO,
  WorkbenchSettingsDTO,
} from "./types.ts";

export type ThemePreference = "system" | "light" | "dark";

const THEME_STORAGE_KEY = "anyscreendive.theme";
const MAX_LOGS = 500;

function readThemePref(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    /* ignore */
  }
  return "system";
}

function resolveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function applyThemeToDom(pref: ThemePreference, resolved: "light" | "dark"): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePref = pref;
}

export interface WorkbenchStoreState {
  route: WorkbenchRoute;
  hydrated: boolean;
  wsConnected: boolean;
  capabilities: CapabilitiesDTO | null;
  plugins: PluginManifestDTO[];
  devices: DeviceItemDTO[];
  settings: WorkbenchSettingsDTO | null;
  storage: StorageQuotaDTO | null;
  logs: LogEntryDTO[];
  addDevicePlugin: PluginManifestDTO | null;
  themePref: ThemePreference;
  resolvedTheme: "light" | "dark";
  language: SupportedLocale;
  logDrawerOpen: boolean;

  navigate: (route: WorkbenchRoute) => void;
  setRouteFromHash: (hash: string) => void;
  setThemePref: (pref: ThemePreference) => void;
  syncSystemTheme: () => void;
  setLanguage: (lang: SupportedLocale) => void;
  toggleLogDrawer: () => void;
  setWsConnected: (connected: boolean) => void;
  openAddDeviceModal: (plugin: PluginManifestDTO) => void;
  closeAddDeviceModal: () => void;
  addToast: (kind: "success" | "error" | "info", message: string) => void;
  clearLogs: () => void;
  hydrateInitial: () => Promise<void>;
  refreshDevicesAndPlugins: () => Promise<void>;
  refreshSettingsAndStorage: () => Promise<void>;
  fetchRecentLogs: (limit?: number) => Promise<void>;
  applyControlEventBatch: (events: ControlEventDTO[]) => void;
}

let nextLocalLogId = 1;

export const useWorkbenchStore = create<WorkbenchStoreState>((set, get) => {
  const initialPref = readThemePref();
  const initialResolved = resolveTheme(initialPref);
  return {
    route: typeof window !== "undefined" ? parseHashRoute(window.location.hash) : { page: "devices" },
    hydrated: false,
    wsConnected: false,
    capabilities: null,
    plugins: [],
    devices: [],
    settings: null,
    storage: null,
    logs: [],
    addDevicePlugin: null,
    themePref: initialPref,
    resolvedTheme: initialResolved,
    language: getAppLanguage(),
    logDrawerOpen: false,

    navigate(route) {
      if (typeof window !== "undefined") {
        const nextHash = formatHashRoute(route);
        if (window.location.hash !== nextHash) window.location.hash = nextHash;
      }
      set({ route });
    },

    setRouteFromHash(hash) {
      set({ route: parseHashRoute(hash) });
    },

    setThemePref(pref) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, pref);
      } catch {
        /* ignore */
      }
      const resolved = resolveTheme(pref);
      applyThemeToDom(pref, resolved);
      set({ themePref: pref, resolvedTheme: resolved });
    },

    syncSystemTheme() {
      const { themePref } = get();
      if (themePref !== "system") return;
      const resolved = resolveTheme("system");
      applyThemeToDom(themePref, resolved);
      set({ resolvedTheme: resolved });
    },

    setLanguage(lang) {
      setAppLanguage(lang);
      set({ language: lang });
    },

    toggleLogDrawer() {
      set((s) => ({ logDrawerOpen: !s.logDrawerOpen }));
    },

    setWsConnected(connected) {
      set({ wsConnected: connected });
    },

    openAddDeviceModal(plugin) {
      set({ addDevicePlugin: plugin });
    },

    closeAddDeviceModal() {
      set({ addDevicePlugin: null });
    },

    addToast(kind, message) {
      if (kind === "success") toast.success(message);
      else if (kind === "error") toast.error(message);
      else toast.info(message);
    },

    clearLogs() {
      set({ logs: [] });
    },

    async hydrateInitial() {
      const [caps, plugins, devices] = await Promise.all([
        coreApi.getCapabilities().catch(() => null),
        coreApi.listPlugins().catch(() => [] as PluginManifestDTO[]),
        coreApi.listDevices().catch(() => [] as DeviceItemDTO[]),
      ]);
      const resolvedPlugins = plugins.length > 0 ? plugins : (caps?.plugins ? [...caps.plugins] : []);
      set({ capabilities: caps, plugins: resolvedPlugins, devices, hydrated: true });
    },

    async refreshDevicesAndPlugins() {
      const [plugins, devices] = await Promise.all([
        coreApi.listPlugins().catch(() => get().plugins),
        coreApi.listDevices().catch(() => get().devices),
      ]);
      set({ plugins, devices });
    },

    async refreshSettingsAndStorage() {
      const [settings, storage] = await Promise.all([
        coreApi.getSettings().catch(() => get().settings),
        coreApi.getStorage().catch(() => get().storage),
      ]);
      set({ settings, storage });
    },

    async fetchRecentLogs(limit = 100) {
      const entries = await coreApi.getRecentLogs(limit).catch(() => null);
      if (entries) set({ logs: entries.slice(-MAX_LOGS) });
    },

    applyControlEventBatch(events) {
      let shouldRefreshDevices = false;
      const incomingLogs: LogEntryDTO[] = [];

      for (const ev of events) {
        if (ev.type === "devices_changed" || ev.type === "device_updated" || ev.type === "plugins_changed") {
          shouldRefreshDevices = true;
        } else if (ev.type === "log") {
          const level =
            ev.level === "error" || ev.level === "warning" || ev.level === "success" ? ev.level : "info";
          incomingLogs.push({
            id: typeof ev.id === "number" ? ev.id : nextLocalLogId++,
            ts: typeof ev.ts === "string" ? ev.ts : new Date().toISOString().slice(11, 19),
            level,
            category: typeof ev.category === "string" ? ev.category : "core",
            message: typeof ev.message === "string" ? ev.message : "",
          });
        }
      }

      if (incomingLogs.length > 0) {
        set((s) => ({ logs: [...s.logs, ...incomingLogs].slice(-MAX_LOGS) }));
      }
      if (shouldRefreshDevices) {
        void get().refreshDevicesAndPlugins();
      }
    },
  };
});

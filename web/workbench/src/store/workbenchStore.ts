import { toast } from "sonner";
import { create } from "zustand";
import { getAppLanguage, setAppLanguage, type SupportedLocale } from "../i18n/index.ts";
import { classifyLlmError, shouldDedupeToast } from "../lib/llmCatalog.ts";
import { formatHashRoute, parseHashRoute, type WorkbenchRoute } from "../lib/routes.ts";
import { ApiError, coreApi, type TlsTier } from "./apiClient.ts";
import type {
  CapabilitiesDTO,
  ControlEventDTO,
  DeviceItemDTO,
  LlmHealthDTO,
  LogEntryDTO,
  PluginManifestDTO,
  SkillsInventoryDTO,
  StorageQuotaDTO,
  WorkbenchSettingsDTO,
} from "./types.ts";

export type ThemePreference = "system" | "light" | "dark";
export type CustomControlEventPayload = Extract<ControlEventDTO, { type: "custom" }>;
export type CustomControlEventHandler = (event: CustomControlEventPayload) => void;

let customControlEventHandler: CustomControlEventHandler | null = null;

/** Registers a listener for generic `ControlEvent` `type === "custom"` events. */
export function setCustomControlEventHandler(handler: CustomControlEventHandler | null): () => void {
  customControlEventHandler = handler;
  return () => {
    if (customControlEventHandler === handler) {
      customControlEventHandler = null;
    }
  };
}

const THEME_STORAGE_KEY = "anyscreendive.theme";
const LLM_ONBOARDING_DISMISSED_KEY = "anyscreendive.llmOnboardingDismissed";
const MAX_LOGS = 500;

function readSessionFlag(key: string): boolean {
  try {
    return sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeSessionFlag(key: string, val: boolean): void {
  try {
    if (val) sessionStorage.setItem(key, "1");
    else sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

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
  authRequired: boolean;
  tlsEnabled: boolean;
  tlsTier: TlsTier;
  caAvailable: boolean;
  caCertUrl: string | null;
  caFingerprintSha256: string | null;
  passwordConfigured: boolean;
  setupRequired: boolean;
  authExtensions: Readonly<Record<string, unknown>> | null;
  wsConnected: boolean;
  capabilities: CapabilitiesDTO | null;
  plugins: PluginManifestDTO[];
  devices: DeviceItemDTO[];
  busyDeviceKeys: string[];
  skills: SkillsInventoryDTO;
  settings: WorkbenchSettingsDTO | null;
  storage: StorageQuotaDTO | null;
  llmHealth: LlmHealthDTO | null;
  llmHealthDismissed: boolean;
  llmOnboardingDismissed: boolean;
  settingsFocusRequest: { readonly id: number; readonly sectionId: string } | null;
  logs: LogEntryDTO[];
  addDevicePlugin: PluginManifestDTO | null;
  addDeviceInitialMode: "create" | "import";
  profilesRevision: number;
  pendingSkillInsert: { readonly id: number; readonly text: string } | null;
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
  openAddDeviceModal: (plugin: PluginManifestDTO, initialMode?: "create" | "import") => void;
  closeAddDeviceModal: () => void;
  bumpProfilesRevision: () => void;
  requestSkillInsert: (skillName: string) => void;
  clearPendingSkillInsert: () => void;
  addToast: (kind: "success" | "error" | "info", message: string) => void;
  clearLogs: () => void;
  hydrateInitial: () => Promise<void>;
  refreshDevicesAndPlugins: () => Promise<void>;
  refreshSkills: () => Promise<SkillsInventoryDTO>;
  refreshSettingsAndStorage: () => Promise<void>;
  refreshLlmHealth: () => Promise<LlmHealthDTO | null>;
  dismissLlmHealthBanner: () => void;
  dismissLlmOnboarding: () => void;
  openLlmOnboarding: () => void;
  openSettingsToSection: (sectionId: string) => void;
  clearSettingsFocusRequest: () => void;
  fetchRecentLogs: (limit?: number) => Promise<void>;
  applyControlEventBatch: (events: ControlEventDTO[]) => void;
}

let nextLocalLogId = 1;
let nextSkillInsertId = 1;
let nextFocusReqId = 1;
let lastToastRecord: { readonly key: string; readonly at: number } | null = null;

export const useWorkbenchStore = create<WorkbenchStoreState>((set, get) => {
  const initialPref = readThemePref();
  const initialResolved = resolveTheme(initialPref);
  return {
    route: typeof window !== "undefined" ? parseHashRoute(window.location.hash) : { page: "devices" },
    hydrated: false,
    authRequired: false,
    tlsEnabled: false,
    tlsTier: "off",
    caAvailable: false,
    caCertUrl: null,
    caFingerprintSha256: null,
    passwordConfigured: false,
    setupRequired: false,
    authExtensions: null,
    wsConnected: false,
    capabilities: null,
    plugins: [],
    devices: [],
    busyDeviceKeys: [],
    skills: { skills: [], installed: [], importDirs: [] },
    settings: null,
    storage: null,
    llmHealth: null,
    llmHealthDismissed: false,
    llmOnboardingDismissed: typeof window !== "undefined" ? readSessionFlag(LLM_ONBOARDING_DISMISSED_KEY) : false,
    settingsFocusRequest: null,
    logs: [],
    addDevicePlugin: null,
    addDeviceInitialMode: "create",
    profilesRevision: 0,
    pendingSkillInsert: null,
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

    openAddDeviceModal(plugin, initialMode = "create") {
      set({ addDevicePlugin: plugin, addDeviceInitialMode: initialMode });
    },

    closeAddDeviceModal() {
      set({ addDevicePlugin: null, addDeviceInitialMode: "create" });
    },

    bumpProfilesRevision() {
      set((s) => ({ profilesRevision: s.profilesRevision + 1 }));
    },

    requestSkillInsert(skillName) {
      set({ pendingSkillInsert: { id: nextSkillInsertId++, text: `/skill:${skillName} ` } });
    },

    clearPendingSkillInsert() {
      set({ pendingSkillInsert: null });
    },

    addToast(kind, message) {
      const now = Date.now();
      const lang = get().language;
      if (kind === "error") {
        const classified = classifyLlmError(message, lang);
        const dedupeKey = `error:${classified.isModelError ? `${classified.code ?? ""}:${classified.title}` : message.trim()}`;
        if (shouldDedupeToast(lastToastRecord, dedupeKey, now)) return;
        lastToastRecord = { key: dedupeKey, at: now };
        if (classified.isModelError) {
          toast.error(classified.title, {
            description: classified.description,
            duration: 8000,
            closeButton: true,
            action: {
              label: lang === "zh-CN" ? "去设置" : "Settings",
              onClick: () => get().openSettingsToSection("settings-llm"),
            },
          });
          return;
        }
        toast.error(message);
        return;
      }
      const dedupeKey = `${kind}:${message.trim()}`;
      if (shouldDedupeToast(lastToastRecord, dedupeKey, now)) return;
      lastToastRecord = { key: dedupeKey, at: now };
      if (kind === "success") toast.success(message);
      else toast.info(message);
    },

    clearLogs() {
      set({ logs: [] });
    },

    async hydrateInitial() {
      let tlsEnabled = get().tlsEnabled;
      let tlsTier = get().tlsTier;
      let caAvailable = get().caAvailable;
      let caCertUrl = get().caCertUrl;
      let caFingerprintSha256 = get().caFingerprintSha256;
      let passwordConfigured = get().passwordConfigured;
      let setupRequired = get().setupRequired;
      let authExtensions = get().authExtensions;
      let authRequired = false;

      try {
        const auth = await coreApi.getAuthStatus();
        tlsEnabled = Boolean(auth.tlsEnabled);
        tlsTier = auth.tlsTier ?? "off";
        caAvailable = Boolean(auth.caAvailable);
        caCertUrl = typeof auth.caCertUrl === "string" ? auth.caCertUrl : null;
        caFingerprintSha256 =
          typeof auth.caFingerprintSha256 === "string" && auth.caFingerprintSha256.trim()
            ? auth.caFingerprintSha256.trim()
            : null;
        passwordConfigured = Boolean(auth.passwordConfigured);
        setupRequired = Boolean(auth.setupRequired);
        authExtensions = auth.extensions && typeof auth.extensions === "object" ? auth.extensions : null;
        if (auth.authenticated === false) {
          set({
            authRequired: true,
            tlsEnabled,
            tlsTier,
            caAvailable,
            caCertUrl,
            caFingerprintSha256,
            passwordConfigured,
            setupRequired,
            authExtensions,
            hydrated: true,
          });
          return;
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          set({ authRequired: true, hydrated: true });
          return;
        }
        // Older Core servers without /api/v1/auth/status fall through to normal hydration.
      }

      const onErr = (err: unknown) => {
        if (err instanceof ApiError && err.status === 401) authRequired = true;
      };
      const [caps, plugins, devices, skills, settings] = await Promise.all([
        coreApi.getCapabilities().catch((e) => { onErr(e); return null; }),
        coreApi.listPlugins().catch((e) => { onErr(e); return [] as PluginManifestDTO[]; }),
        coreApi.listDevices().catch((e) => { onErr(e); return [] as DeviceItemDTO[]; }),
        coreApi.listSkills().catch((e) => { onErr(e); return { skills: [], installed: [], importDirs: [] } as SkillsInventoryDTO; }),
        coreApi.getSettings().catch((e) => { onErr(e); return get().settings; }),
      ]);
      const resolvedPlugins = plugins.length > 0 ? plugins : (caps?.plugins ? [...caps.plugins] : []);
      set({
        capabilities: caps,
        plugins: resolvedPlugins,
        devices,
        skills,
        settings,
        authRequired,
        tlsEnabled,
        tlsTier,
        caAvailable,
        caCertUrl,
        caFingerprintSha256,
        passwordConfigured,
        setupRequired,
        authExtensions,
        hydrated: true,
      });
    },

    async refreshDevicesAndPlugins() {
      const [plugins, devices] = await Promise.all([
        coreApi.listPlugins().catch(() => get().plugins),
        coreApi.listDevices().catch(() => get().devices),
      ]);
      set({ plugins, devices });
    },

    async refreshSkills() {
      const next = await coreApi.listSkills().catch(() => get().skills);
      set({ skills: next });
      return next;
    },

    async refreshSettingsAndStorage() {
      const [settings, storage] = await Promise.all([
        coreApi.getSettings().catch(() => get().settings),
        coreApi.getStorage().catch(() => get().storage),
      ]);
      set({ settings, storage });
    },

    async refreshLlmHealth() {
      const health = await coreApi.getLlmHealth().catch(() => null);
      if (health) set({ llmHealth: health, llmHealthDismissed: false });
      return health;
    },

    dismissLlmHealthBanner() {
      set({ llmHealthDismissed: true });
    },

    dismissLlmOnboarding() {
      writeSessionFlag(LLM_ONBOARDING_DISMISSED_KEY, true);
      set({ llmOnboardingDismissed: true });
    },

    openLlmOnboarding() {
      writeSessionFlag(LLM_ONBOARDING_DISMISSED_KEY, false);
      set({ llmOnboardingDismissed: false });
    },

    openSettingsToSection(sectionId) {
      get().navigate({ page: "settings" });
      set({ settingsFocusRequest: { id: nextFocusReqId++, sectionId } });
    },

    clearSettingsFocusRequest() {
      set({ settingsFocusRequest: null });
    },

    async fetchRecentLogs(limit = 100) {
      const entries = await coreApi.getRecentLogs(limit).catch(() => null);
      if (entries) set({ logs: entries.slice(-MAX_LOGS) });
    },

    applyControlEventBatch(events) {
      let shouldRefreshDevices = false;
      let shouldRefreshSkills = false;
      let shouldHydrate = false;
      let nextBusyKeys: string[] | null = null;
      const incomingLogs: LogEntryDTO[] = [];

      for (const ev of events) {
        switch (ev.type) {
          case "devices_changed":
          case "plugins_changed":
          case "host_wake_jump":
            shouldRefreshDevices = true;
            break;
          case "capabilities_changed":
            shouldHydrate = true;
            break;
          case "skills_changed":
            shouldRefreshSkills = true;
            break;
          case "task_updated":
          case "control_snapshot":
          case "busy_devices_changed":
            nextBusyKeys = [...ev.busyDeviceKeys];
            break;
          case "reports_changed":
            break;
          case "custom":
            customControlEventHandler?.(ev);
            break;
          case "log":
            incomingLogs.push({
              id: nextLocalLogId++,
              ts: ev.timestamp.length >= 19 ? ev.timestamp.slice(11, 19) : ev.timestamp,
              level: ev.level === "warn" ? "warning" : ev.level,
              category: ev.category,
              message: ev.message,
            });
            break;
          default: {
            const _exhaustive: never = ev;
            void _exhaustive;
          }
        }
      }

      if (incomingLogs.length > 0 || nextBusyKeys !== null) {
        set((s) => ({
          ...(incomingLogs.length > 0 ? { logs: [...s.logs, ...incomingLogs].slice(-MAX_LOGS) } : {}),
          ...(nextBusyKeys !== null ? { busyDeviceKeys: nextBusyKeys } : {}),
        }));
      }
      if (shouldHydrate) {
        void get().hydrateInitial();
      } else {
        if (shouldRefreshDevices) void get().refreshDevicesAndPlugins();
        if (shouldRefreshSkills) void get().refreshSkills();
      }
    },
  };
});

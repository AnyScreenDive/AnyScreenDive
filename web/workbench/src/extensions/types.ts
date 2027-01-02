import type { ReactNode } from "react";
import type { PlatformKind, StarterPromptCard, SwiftRunCard } from "../chat/types.ts";
import type { SupportedLocale } from "../i18n/index.ts";
import type { WorkbenchRoute } from "../lib/routes.ts";
import type { AuthStatusDTO, TlsTier } from "../store/apiClient.ts";
import type {
  CapabilitiesDTO,
  DeviceItemDTO,
  PluginManifestDTO,
  ReportSummaryDTO,
  RunCardDTO,
  SkillsInventoryDTO,
  WorkbenchSettingsDTO,
} from "../store/types.ts";
import type { CustomControlEventPayload } from "../store/workbenchStore.ts";

export interface WorkbenchBrandConfig {
  readonly name: string;
  readonly logo?: ReactNode;
  readonly devBadge?: boolean;
}

export interface WorkbenchContext {
  readonly route: WorkbenchRoute;
  readonly capabilities: CapabilitiesDTO | null;
  readonly plugins: readonly PluginManifestDTO[];
  readonly devices: readonly DeviceItemDTO[];
  readonly skills: SkillsInventoryDTO;
  readonly settings: WorkbenchSettingsDTO | null;
  readonly language: SupportedLocale;
  readonly resolvedTheme: "light" | "dark";
  readonly navigate: (route: WorkbenchRoute) => void;
  readonly refreshDevices: () => Promise<void>;
  readonly refreshSkills: () => Promise<SkillsInventoryDTO>;
  readonly refreshSettings: () => Promise<void>;
  readonly openAddDeviceModal: (plugin: PluginManifestDTO, mode?: "create" | "import") => void;
  readonly addToast: (kind: "success" | "error" | "info", message: string) => void;
}

export interface WorkbenchAuthContext {
  readonly authenticated: boolean;
  readonly authRequired: boolean;
  readonly setupRequired: boolean;
  readonly passwordConfigured: boolean;
  readonly tlsEnabled: boolean;
  readonly tlsTier: TlsTier;
  readonly caAvailable: boolean;
  readonly caCertUrl: string | null;
  readonly caFingerprintSha256: string | null;
  readonly extensions?: Readonly<Record<string, unknown>> | null;
  readonly authStatus?: AuthStatusDTO | null;
  readonly refreshAuth: () => Promise<void>;
}

export interface HomeSectionContext extends WorkbenchContext {
  readonly sectionId: string;
  readonly plugin: PluginManifestDTO | null;
  readonly sectionDevices: readonly DeviceItemDTO[];
  readonly openDevice: (pluginId: string, deviceId: string, sessionId?: string) => void;
}

export interface DeviceDetailSlotContext extends WorkbenchContext {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly device: DeviceItemDTO;
  readonly generation: number | null;
  readonly currentUrl: string;
  readonly activeSessionId: string | null;
  readonly isAIActive: boolean;
  readonly insertSkill: (skillName: string) => void;
}

export interface DeviceDetailTabContributor {
  readonly id: string;
  readonly label: ReactNode;
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly render: (ctx: DeviceDetailSlotContext) => ReactNode;
}

export interface DeviceDetailSlotContributor {
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly renderTopStrip?: (ctx: DeviceDetailSlotContext) => ReactNode;
  readonly rightPaneTabs?: readonly DeviceDetailTabContributor[];
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly renderTopbarActions?: (ctx: DeviceDetailSlotContext) => ReactNode;
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly renderLeftPane?: (ctx: DeviceDetailSlotContext) => ReactNode;
}

export interface SettingsSectionContributor {
  readonly id: string;
  readonly label: string;
  readonly placement?: "before" | "after";
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly render: (ctx: WorkbenchContext) => ReactNode;
}

export interface SkillTabContributor {
  readonly id: string;
  readonly label: ReactNode;
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly render: (ctx: WorkbenchContext) => ReactNode;
}

export interface StarterPromptContext {
  readonly platform: PlatformKind;
  readonly deviceKind: "mobile" | "browser" | "desktop";
  readonly serial?: string;
  readonly deviceLabel?: string | null;
  readonly isZh: boolean;
}

export interface StarterPromptItem {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly subtitle?: string;
  readonly icon?: StarterPromptCard["icon"];
  readonly stepCount?: number;
}

export interface RunCardActionDTO extends RunCardDTO {
  readonly runId: string;
  /** @deprecated Prefer `runId` and `reportUrl`; avoid depending on server host filesystem paths. */
  readonly runDirectoryPath?: string;
  readonly sharedURLString?: string | null;
}

export interface WorkbenchExtensionPack {
  readonly brand?: WorkbenchBrandConfig;
  readonly defaultLocale?: SupportedLocale;
  /**
   * Custom authentication gate rendered before the main Workbench shell.
   * Return `null` when `ctx.authenticated` is `true`; return a React element (do not call React hooks directly inside the callback).
   */
  readonly renderAuthGate?: (ctx: WorkbenchAuthContext) => ReactNode | null;
  readonly homeSectionOrder?: readonly string[];
  /** Custom home section renderers; return a React element (do not call React hooks directly inside the callback). */
  readonly homeSections?: Readonly<Record<string, (ctx: HomeSectionContext) => ReactNode>>;
  readonly deviceDetailSlots?: Readonly<Record<string, DeviceDetailSlotContributor>>;
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly renderRunCardActions?: (card: RunCardActionDTO) => ReactNode;
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly renderReportActions?: (report: ReportSummaryDTO) => ReactNode;
  readonly settingsSections?: readonly SettingsSectionContributor[];
  readonly skillCenterTabs?: readonly SkillTabContributor[];
  readonly getStarterPrompts?: (ctx: StarterPromptContext) => readonly StarterPromptItem[] | null;
  /** Return a React element (or `null`); do not call React hooks directly inside the callback. */
  readonly renderGlobalOverlays?: (ctx: WorkbenchContext) => ReactNode;
  readonly onExtensionControlEvent?: (ev: CustomControlEventPayload) => void;
  readonly i18nOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/**
 * Orders `DevicesHome` plugin and custom sections:
 * - Without `homeSectionOrder`: populated plugins first, then empty plugins, then custom sections.
 * - With `homeSectionOrder`: explicit IDs first (in order, if known), followed by remaining plugin/custom IDs.
 */
export function orderHomeSectionIds(opts: {
  readonly pluginIds: readonly string[];
  readonly customSectionIds?: readonly string[];
  readonly deviceCountByPlugin: Readonly<Record<string, number>>;
  readonly homeSectionOrder?: readonly string[];
}): string[] {
  const customIds = opts.customSectionIds ?? [];
  const defaultPluginOrder = [...opts.pluginIds].sort(
    (a, b) => Number((opts.deviceCountByPlugin[b] ?? 0) > 0) - Number((opts.deviceCountByPlugin[a] ?? 0) > 0),
  );
  const known = new Set<string>([...defaultPluginOrder, ...customIds]);
  if (!opts.homeSectionOrder || opts.homeSectionOrder.length === 0) {
    const out = [...defaultPluginOrder];
    for (const id of customIds) {
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of opts.homeSectionOrder) {
    const id = raw.trim();
    if (!id || seen.has(id) || !known.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of [...defaultPluginOrder, ...customIds]) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

const SCHEMA_LABEL_TO_FIELD_KEY: Readonly<Record<string, string>> = {
  "display name": "name",
  "initial url": "initialUrl",
  "viewport width": "viewportWidth",
  "viewport height": "viewportHeight",
  "browser executable": "browserPath",
  "browser executable path": "browserPath",
  "profile directory": "profileDirectory",
  "scale factor": "deviceScaleFactor",
  "scale factor (dpr)": "deviceScaleFactor",
  "stream quality": "quality",
  "headless mode": "headless",
  host: "host",
  port: "port",
  password: "password",
  "preferred width": "preferredWidth",
  "preferred height": "preferredHeight",
  "adb address": "address",
  "view only": "viewOnly",
};

export type TranslateFn = (key: string, options: { defaultValue: string }) => string;

/** Resolves localized schema field label via `devices.field_<key>` with raw-title fallback mapping. */
export function localizeSchemaFieldLabel(fieldKey: string, rawLabel: string, t: TranslateFn): string {
  const mappedKey = SCHEMA_LABEL_TO_FIELD_KEY[rawLabel.trim().toLowerCase()] ?? fieldKey;
  const i18nKey = `devices.field_${mappedKey}`;
  const translated = t(i18nKey, { defaultValue: rawLabel });
  return translated || rawLabel;
}

/** Localizes common dynamic field option labels such as `Auto-detect`. */
export function localizeSchemaOptionLabel(value: string, rawLabel: string, t: TranslateFn): string {
  const norm = rawLabel.trim().toLowerCase();
  if (value === "" || norm === "auto-detect" || norm === "auto detect") {
    return t("profiles.browserDefaultOption", { defaultValue: rawLabel || "Auto-detect" });
  }
  return rawLabel;
}

export function normalizeStarterPromptItems(items: readonly StarterPromptItem[]): StarterPromptCard[] {
  return items.map((item) => ({
    id: item.id,
    icon: item.icon ?? "inspect",
    title: item.title,
    subtitle: item.subtitle ?? item.prompt,
    stepCount: item.stepCount ?? 1,
    prompt: item.prompt,
  }));
}

export function toRunCardActionDTO(
  card: SwiftRunCard,
  reportUrl?: string | null,
): RunCardActionDTO {
  const rawExt = (card as unknown as { extensions?: Record<string, unknown> }).extensions;
  return {
    id: card.runId,
    runId: card.runId,
    title: card.title,
    status: card.status,
    outcome: (card.outcome as RunCardDTO["outcome"]) ?? null,
    ...(typeof card.totalWallSec === "number"
      ? { durationMs: Math.round(card.totalWallSec * 1000) }
      : typeof card.wallSec === "number"
        ? { durationMs: Math.round(card.wallSec * 1000) }
        : {}),
    reportId: card.runId,
    ...(reportUrl ? { reportUrl } : card.reportURLString ? { reportUrl: card.reportURLString } : {}),
    ...(card.runDirectoryPath ? { runDirectoryPath: card.runDirectoryPath } : {}),
    ...(card.sharedURLString !== undefined ? { sharedURLString: card.sharedURLString } : {}),
    ...(rawExt && typeof rawExt === "object" ? { extensions: rawExt } : {}),
  };
}

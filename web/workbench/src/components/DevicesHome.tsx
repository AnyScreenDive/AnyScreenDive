import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Download, Globe, Monitor, Plus, Search, Settings2, Smartphone, Sparkles, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import { orderHomeSectionIds, type HomeSectionContext } from "../extensions/types.ts";
import { isSupportedInstanceSchema } from "../lib/instance-schema.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO, PluginManifestDTO } from "../store/types.ts";
import { canUseLlm } from "../store/llmProvider.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { AnyScreenDiveOrbLogo, BrandSquircleIcon, LiveStatusDot } from "./OrbLogo.tsx";
import { PluginProfileManagerModal } from "./PluginProfileManagerModal.tsx";
import {
  formatProfileDisplayName,
  formatProfileSummary,
  getProfileCookieCount,
  type PluginProfileDTO,
} from "./PluginProfileSection.tsx";
import { ProfileAvatarBadge } from "./ProfileAvatarBadge.tsx";
import { MacDialog, MacMenu, MacSegmentedControl, MacTooltip, type MacMenuItemSpec } from "./ui/MacPrimitives.tsx";

type FleetFilter = "all" | "active" | "idle";
type EffectiveDeviceState = "busy" | "leased" | "available" | "offline";

const STATE_SORT_RANK: Record<EffectiveDeviceState, number> = {
  busy: 0,
  leased: 1,
  available: 2,
  offline: 3,
};

function getEffectiveDeviceState(device: DeviceItemDTO, busySet: ReadonlySet<string>): EffectiveDeviceState {
  if (device.state === "offline") return "offline";
  if (device.state === "busy" || busySet.has(`${device.pluginId}:${device.id}`)) return "busy";
  if (device.state === "leased") return "leased";
  return "available";
}

function stateBadgeClass(state: EffectiveDeviceState): string {
  if (state === "available") return "is-green";
  if (state === "leased") return "is-accent";
  if (state === "busy") return "is-orange";
  return "is-neutral";
}

function stateDotColor(state: EffectiveDeviceState): string {
  if (state === "available") return "var(--wb-green)";
  if (state === "leased") return "var(--wb-accent)";
  if (state === "busy") return "var(--wb-orange)";
  return "var(--wb-text-tertiary)";
}

function formatFleetDeviceId(raw: string): string {
  const s = raw.trim();
  if (s.length <= 28) return s;
  const colonIdx = s.lastIndexOf(":");
  if (colonIdx > 0 && colonIdx < s.length - 1 && /^\d+$/.test(s.slice(colonIdx + 1))) {
    const host = s.slice(0, colonIdx);
    const port = s.slice(colonIdx + 1);
    return `${host.slice(0, 14)}…:${port}`;
  }
  return `${s.slice(0, 12)}…${s.slice(-10)}`;
}

function isNetworkAdbDevice(device: DeviceItemDTO): boolean {
  const conn = typeof device.meta?.connectionType === "string" ? device.meta.connectionType.toLowerCase() : "";
  return conn === "tcp" || conn === "wireless" || conn === "network" || device.id.includes(":");
}

function pluginSupportsCrud(plugin: PluginManifestDTO): boolean {
  return Boolean(
    plugin.features?.includes("instance-crud") && isSupportedInstanceSchema(plugin.instanceConfigSchema),
  );
}

function pluginEmptyIcon(pluginId: string) {
  if (pluginId.includes("chrome") || pluginId.includes("web")) return <Globe size={15} />;
  if (pluginId.includes("vnc") || pluginId.includes("desktop")) return <Monitor size={15} />;
  return <Smartphone size={15} />;
}

function DeviceRow({ icon, title, badges, meta, actions, disabled, onOpen, openLabel }: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly badges?: ReactNode;
  readonly meta: ReactNode;
  readonly actions?: ReactNode;
  readonly disabled?: boolean;
  readonly openLabel: string;
  readonly onOpen: () => void;
}) {
  return (
    <div className={disabled ? "wb-row" : "wb-row is-clickable"}>
      {icon}
      <div className={disabled ? "wb-row-main" : "wb-row-main cursor-pointer"} onClick={disabled ? undefined : onOpen}>
        <div className="wb-row-title-line">
          <span className="wb-row-title">{title}</span>
          {badges}
        </div>
        <div className="wb-row-meta wb-tabular">{meta}</div>
      </div>
      <div className="wb-row-actions">
        {actions}
        <button type="button" className="wb-detail-cta" disabled={disabled} onClick={onOpen}>
          <span>{openLabel}</span>
          <ChevronRight size={12} />
        </button>
      </div>
    </div>
  );
}

export function DevicesHome() {
  const { t } = useTranslation();
  const extension = useWorkbenchExtension();
  const {
    route,
    hydrated,
    authRequired,
    capabilities,
    plugins,
    devices,
    busyDeviceKeys,
    skills,
    profilesRevision,
    settings,
    language,
    resolvedTheme,
    llmOnboardingDismissed,
    navigate,
    openAddDeviceModal,
    openLlmOnboarding,
    refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettingsAndStorage,
    addToast,
  } = useWorkbenchStore();

  useEffect(() => {
    if (!settings) void refreshSettingsAndStorage();
  }, [settings, refreshSettingsAndStorage]);

  const hasLlmKey = canUseLlm(settings?.llm);

  const [confirmRemove, setConfirmRemove] = useState<DeviceItemDTO | null>(null);
  const [removing, setRemoving] = useState(false);
  const [profilesByPlugin, setProfilesByPlugin] = useState<Record<string, PluginProfileDTO[]>>({});
  const [creatingProfileKey, setCreatingProfileKey] = useState<string | null>(null);
  const [managePlugin, setManagePlugin] = useState<PluginManifestDTO | null>(null);
  const [fleetQuery, setFleetQuery] = useState("");
  const [fleetFilter, setFleetFilter] = useState<FleetFilter>("all");
  const busySet = useMemo(() => new Set(busyDeviceKeys), [busyDeviceKeys]);

  const profilePluginIds = plugins
    .filter((p) => p.features?.includes("instance-profiles"))
    .map((p) => p.pluginId)
    .join(",");

  const fetchPluginProfiles = useCallback(async () => {
    const ids = profilePluginIds ? profilePluginIds.split(",") : [];
    if (ids.length === 0) return;
    const entries = await Promise.all(
      ids.map(async (pid) => {
        try {
          const res = await fetch(`/api/v1/plugins/${encodeURIComponent(pid)}/profiles`, { credentials: "same-origin" });
          const data = (await res.json()) as { ok?: boolean; profiles?: PluginProfileDTO[] };
          return [pid, res.ok && data.ok && Array.isArray(data.profiles) ? data.profiles : []] as const;
        } catch {
          return null;
        }
      }),
    );
    setProfilesByPlugin((prev) => {
      const next = { ...prev };
      for (const e of entries) {
        if (e) next[e[0]] = e[1];
      }
      return next;
    });
  }, [profilePluginIds]);

  useEffect(() => {
    if (!hydrated || authRequired) return;
    void fetchPluginProfiles();
  }, [hydrated, authRequired, fetchPluginProfiles, devices.length, profilesRevision]);

  const handleQuickCreateBrowser = async (plugin: PluginManifestDTO, profile?: PluginProfileDTO) => {
    const key = profile ? `${plugin.pluginId}:${profile.id}` : `${plugin.pluginId}:blank`;
    if (creatingProfileKey) return;
    setCreatingProfileKey(key);
    try {
      await coreApi.createDeviceInstance(
        plugin.pluginId,
        profile ? { profileId: profile.id } : { name: t("profiles.blankBrowserName", "Chrome") },
      );
      await refreshDevicesAndPlugins();
      addToast("success", t("devices.addSuccess"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("devices.addFailed"));
    } finally {
      setCreatingProfileKey(null);
    }
  };

  // Silent background polling (no manual refresh button)
  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    let inFlight = false;
    const poll = async () => {
      window.clearTimeout(timer);
      if (document.hidden || inFlight) return;
      inFlight = true;
      await refreshDevicesAndPlugins().catch(() => {});
      inFlight = false;
      if (!stopped && !document.hidden) timer = window.setTimeout(poll, 4000);
    };
    const onVis = () => {
      if (!document.hidden) void poll();
    };
    timer = window.setTimeout(poll, 4000);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refreshDevicesAndPlugins]);

  const grouped = new Map<string, { plugin: PluginManifestDTO | null; items: DeviceItemDTO[] }>();
  for (const plugin of plugins) {
    grouped.set(plugin.pluginId, { plugin, items: [] });
  }
  for (const device of devices) {
    const bucket = grouped.get(device.pluginId) ?? { plugin: null, items: [] };
    bucket.items.push(device);
    grouped.set(device.pluginId, bucket);
  }
  for (const bucket of grouped.values()) {
    bucket.items.sort((a, b) => {
      const rankDiff = STATE_SORT_RANK[getEffectiveDeviceState(a, busySet)] - STATE_SORT_RANK[getEffectiveDeviceState(b, busySet)];
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
  }

  const showFleetToolbar = devices.length > 4;
  const normalizedQuery = showFleetToolbar ? fleetQuery.trim().toLowerCase() : "";
  const isFilteringFleet = showFleetToolbar && (normalizedQuery.length > 0 || fleetFilter !== "all");
  const matchesFleet = (device: DeviceItemDTO) => {
    if (!showFleetToolbar) return true;
    const effState = getEffectiveDeviceState(device, busySet);
    if (fleetFilter === "active" && effState !== "busy" && effState !== "leased") return false;
    if (fleetFilter === "idle" && effState !== "available") return false;
    if (!normalizedQuery) return true;
    const profileName = typeof device.meta?.profileName === "string" ? device.meta.profileName : "";
    const hay = `${device.name} ${device.id} ${device.pluginId} ${device.platform} ${profileName}`.toLowerCase();
    return hay.includes(normalizedQuery);
  };
  const visibleTotal = isFilteringFleet ? devices.filter(matchesFleet).length : devices.length;

  const deviceCountByPlugin: Record<string, number> = {};
  for (const [pid, entry] of grouped.entries()) {
    deviceCountByPlugin[pid] = entry.items.length;
  }
  const customSections = extension?.homeSections ?? {};
  const orderedSectionIds = orderHomeSectionIds({
    pluginIds: Array.from(grouped.keys()),
    customSectionIds: Object.keys(customSections),
    deviceCountByPlugin,
    homeSectionOrder: extension?.homeSectionOrder,
  });
  const onlineCount = devices.filter((d) => d.state !== "offline").length;
  const activeCount = devices.filter((d) => {
    const s = getEffectiveDeviceState(d, busySet);
    return s === "busy" || s === "leased";
  }).length;
  const subtitle = devices.length > 0
    ? activeCount > 0
      ? t("devices.homeSummaryWithActive", { total: devices.length, online: onlineCount, active: activeCount, plugins: grouped.size })
      : t("devices.homeSummary", { total: devices.length, online: onlineCount, plugins: grouped.size })
    : t("devices.subtitle");

  const stateLabel = (state: string) => {
    if (state === "available") return t("devices.stateAvailable");
    if (state === "leased") return t("devices.stateLeased");
    if (state === "busy") return t("devices.stateBusy");
    if (state === "offline") return t("devices.stateOffline");
    return state;
  };

  const handleConfirmRemove = async () => {
    if (!confirmRemove || removing) return;
    setRemoving(true);
    try {
      await coreApi.deleteDeviceInstance(confirmRemove.pluginId, confirmRemove.id);
      await refreshDevicesAndPlugins();
      addToast("success", t("devices.removeSuccess"));
      setConfirmRemove(null);
    } catch (err) {
      if (err instanceof ApiError && err.errorCode) {
        addToast("error", t(`errors.${err.errorCode}`, { defaultValue: err.message }));
      } else {
        addToast("error", err instanceof Error ? err.message : t("devices.removeFailed"));
      }
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <header className="wb-page-header flex-wrap">
        <div className="flex flex-col min-w-0">
          <h1 className="wb-page-title">{t("devices.title")}</h1>
          <span className="wb-page-subtitle wb-tabular">{hydrated ? subtitle : "\u00a0"}</span>
        </div>
        {hydrated && showFleetToolbar && (
          <div className="ml-auto flex items-center gap-2 flex-wrap justify-end">
            <div className="relative w-[180px] sm:w-[210px]">
              <Search size={12.5} className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-wb-faint" />
              <input
                type="text"
                className="wb-input !h-[28px] !pl-7 !pr-7"
                placeholder={t("devices.searchPlaceholder", "Search devices…")}
                aria-label={t("devices.searchPlaceholder", "Search devices…")}
                value={fleetQuery}
                onChange={(e) => setFleetQuery(e.target.value)}
              />
              {fleetQuery && (
                <button
                  type="button"
                  aria-label={t("common.close")}
                  className="appearance-none border-0 bg-transparent p-0.5 text-wb-faint hover:text-wb-text absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer"
                  onClick={() => setFleetQuery("")}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <MacSegmentedControl<FleetFilter>
              value={fleetFilter}
              onValueChange={setFleetFilter}
              ariaLabel={t("devices.title")}
              style={{ minWidth: 0 }}
              options={[
                { value: "all", label: t("devices.filterAll", "All") },
                { value: "active", label: t("devices.filterActive", "Active") },
                { value: "idle", label: t("devices.filterIdle", "Idle") },
              ]}
            />
          </div>
        )}
      </header>

      <div className="wb-scroll-page wb-scroll-hidden">
        {hydrated && (
          <div className="wb-centered-col wb-home-fade">
            {settings && !hasLlmKey && llmOnboardingDismissed && (
              <div
                role="status"
                data-testid="llm-unconfigured-banner"
                className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-[11px] bg-wb-accent-soft border-[0.5px] border-wb-accent-border text-[12.5px]"
              >
                <Sparkles size={14} className="text-wb-accent shrink-0" />
                <span className="flex-1 min-w-0 text-wb-text">{t("llm.unconfiguredBanner")}</span>
                <button
                  type="button"
                  className="wb-pill-btn is-compact is-primary shrink-0"
                  onClick={() => openLlmOnboarding()}
                >
                  {t("llm.unconfiguredBannerAction")}
                </button>
              </div>
            )}
            {devices.length === 0 && (
              <div className="wb-welcome-hero">
                <div className="wb-welcome-orb-wrap">
                  {extension?.brand?.logo ?? <AnyScreenDiveOrbLogo size={46} />}
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="wb-welcome-title">{t("devices.welcomeTitle")}</h2>
                  <p className="wb-welcome-sub">{t("devices.welcomeSub")}</p>
                </div>
              </div>
            )}

            {authRequired ? (
              <div className="wb-card p-5 flex items-center gap-3 !border-wb-orange/40 bg-wb-orange-soft/50">
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold text-wb-text">{t("errors.UNAUTHORIZED")}</div>
                  <div className="text-[12px] text-wb-muted mt-0.5">{t("devices.authRequiredHint")}</div>
                </div>
              </div>
            ) : orderedSectionIds.length === 0 ? (
              <div className="wb-source-empty">
                <span className="wb-source-empty-icon" aria-hidden="true"><Smartphone size={15} /></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold leading-snug">{t("devices.noPluginsTitle")}</div>
                  <div className="text-[12px] text-wb-muted mt-0.5">{t("devices.noPluginsBody")}</div>
                </div>
              </div>
            ) : (
              orderedSectionIds.map((pluginId) => {
                const groupEntry = grouped.get(pluginId);
                const plugin = groupEntry?.plugin ?? null;
                const items = groupEntry?.items ?? [];
                const customRenderer = customSections[pluginId];
                if (customRenderer) {
                  const sectionCtx: HomeSectionContext = {
                    sectionId: pluginId,
                    plugin,
                    sectionDevices: items,
                    route,
                    capabilities,
                    plugins,
                    devices,
                    skills,
                    settings,
                    language,
                    resolvedTheme,
                    navigate,
                    openDevice: (pid, did, sid) =>
                      navigate({ page: "device", pluginId: pid, deviceId: did, ...(sid ? { sessionId: sid } : {}) }),
                    openAddDeviceModal,
                    refreshDevices: refreshDevicesAndPlugins,
                    refreshSkills,
                    refreshSettings: refreshSettingsAndStorage,
                    addToast,
                  };
                  return <div key={pluginId}>{customRenderer(sectionCtx)}</div>;
                }
                if (!groupEntry) return null;
                const canAdd = plugin ? pluginSupportsCrud(plugin) : false;
                const supportsProfiles = Boolean(plugin?.features?.includes("instance-profiles"));
                const pluginProfiles = supportsProfiles ? (profilesByPlugin[pluginId] ?? []) : [];
                const displayName = t(`devices.pluginName_${pluginId}`, { defaultValue: plugin?.name ?? pluginId });
                const renderSectionActions = () => {
                  if (!canAdd || !plugin) return null;
                  if (!supportsProfiles) {
                    return (
                      <button
                        type="button"
                        className="ml-auto wb-pill-btn is-compact active:scale-[0.97]"
                        onClick={() => openAddDeviceModal(plugin)}
                      >
                        <Plus size={12} />
                        <span>{t("devices.addDevice")}</span>
                      </button>
                    );
                  }
                  const customProfiles = pluginProfiles.filter((p) => p.source !== "builtin");
                  const builtinProfiles = pluginProfiles.filter((p) => p.source === "builtin");
                  const menuItems: MacMenuItemSpec[] = [];
                  for (const prof of customProfiles) {
                    const label = formatProfileDisplayName(prof, t);
                    const count = getProfileCookieCount(prof);
                    const email = typeof prof.meta?.accountEmail === "string" ? prof.meta.accountEmail : "";
                    const summary = formatProfileSummary(prof);
                    const desc = [email, summary, count !== null ? t("profiles.cookieCount", { count }) : ""]
                      .filter(Boolean)
                      .join(" · ");
                    menuItems.push({
                      id: `prof:${prof.id}`,
                      label,
                      ...(desc ? { description: desc } : {}),
                      icon: <ProfileAvatarBadge name={label} avatarDataUrl={prof.avatarDataUrl} size={15} />,
                      disabled: creatingProfileKey !== null,
                      onSelect: () => void handleQuickCreateBrowser(plugin, prof),
                    });
                  }
                  if (customProfiles.length > 0 && builtinProfiles.length > 0) {
                    menuItems.push({ type: "separator", id: "sep-builtin" });
                  }
                  for (const prof of builtinProfiles) {
                    const label = formatProfileDisplayName(prof, t);
                    menuItems.push({
                      id: `prof:${prof.id}`,
                      label: prof.source === "builtin" && prof.name === "Blank" ? t("profiles.newBlankBrowser", "New Blank Browser") : label,
                      description: prof.subtitle || t("profiles.blankSub", "Clean session"),
                      icon: <Plus size={12.5} />,
                      disabled: creatingProfileKey !== null,
                      onSelect: () => void handleQuickCreateBrowser(plugin, prof),
                    });
                  }
                  if (menuItems.length > 0) menuItems.push({ type: "separator", id: "sep-import" });
                  menuItems.push({
                    id: "import-profile",
                    label: t("profiles.importBtn", "Import Profile"),
                    icon: <Download size={12.5} />,
                    onSelect: () => openAddDeviceModal(plugin, "import"),
                  });
                  return (
                    <div className="ml-auto flex items-center gap-1.5 justify-end">
                      <MacMenu
                        trigger={
                          <>
                            <Plus size={12} />
                            <span>{creatingProfileKey ? t("common.saving") : t("profiles.newBrowser", "New Browser")}</span>
                            <ChevronDown size={11.5} className="opacity-70" />
                          </>
                        }
                        triggerClassName="wb-pill-btn is-compact active:scale-[0.97] whitespace-nowrap"
                        disabled={creatingProfileKey !== null}
                        items={menuItems}
                      />
                      <MacTooltip content={t("profiles.manageProfiles", "Manage Profiles")}>
                        <button
                          type="button"
                          aria-label={t("profiles.manageProfiles", "Manage Profiles")}
                          className="wb-pill-btn is-icon-only active:scale-[0.97] shrink-0"
                          onClick={() => setManagePlugin(plugin)}
                        >
                          <Settings2 size={13} />
                        </button>
                      </MacTooltip>
                    </div>
                  );
                };

                const visibleItems = items.filter(matchesFleet);
                if (isFilteringFleet && visibleItems.length === 0) return null;

                if (items.length === 0) {
                  return (
                    <section key={pluginId} aria-label={displayName}>
                      <div className="wb-source-empty flex-wrap gap-y-2">
                        <span className="wb-source-empty-icon" aria-hidden="true">{pluginEmptyIcon(pluginId)}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-[13.5px] font-semibold leading-snug">{displayName}</span>
                          </div>
                          <div className="text-[12px] text-wb-muted mt-0.5">{t("devices.emptyTitle")}</div>
                        </div>
                        {renderSectionActions()}
                      </div>
                    </section>
                  );
                }

                return (
                  <section key={pluginId} aria-label={displayName}>
                    <div className="wb-section-head">
                      <h2 className="wb-section-title">{displayName}</h2>
                      <span className="wb-badge is-neutral wb-tabular">
                        {isFilteringFleet ? `${visibleItems.length}/${items.length}` : items.length}
                      </span>
                      {renderSectionActions()}
                    </div>

                    <div className="wb-card">
                      {visibleItems.map((device) => {
                        const effectiveState = getEffectiveDeviceState(device, busySet);
                        const online = effectiveState !== "offline";
                        const dims =
                          device.capabilities.nativeWidth > 0 && device.capabilities.nativeHeight > 0
                            ? `${device.capabilities.nativeWidth}×${device.capabilities.nativeHeight}`
                            : "";
                        const adbState =
                          typeof device.meta?.adbState === "string"
                            ? device.meta.adbState.trim().toLowerCase()
                            : "";
                        const adbHint =
                          adbState === "unauthorized"
                            ? t("devices.adbUnauthorized")
                            : adbState === "no permissions"
                              ? t("devices.adbNoPermissions")
                              : adbState === "offline"
                                ? isNetworkAdbDevice(device)
                                  ? t("devices.adbOfflineNetwork")
                                  : t("devices.adbOffline")
                                : "";
                        const rawProfileName = typeof device.meta?.profileName === "string" ? device.meta.profileName.trim() : "";
                        const isBlankProfile = rawProfileName.toLowerCase() === "blank";
                        const profileName = isBlankProfile ? t("profiles.builtinBlankLabel", "Blank") : rawProfileName;
                        const profileAvatar = typeof device.meta?.profileAvatarDataUrl === "string" ? device.meta.profileAvatarDataUrl : null;
                        const formattedId = formatFleetDeviceId(device.id);
                        return (
                          <DeviceRow
                            key={`${device.pluginId}:${device.id}`}
                            icon={
                              rawProfileName && !isBlankProfile ? (
                                <ProfileAvatarBadge
                                  name={profileName}
                                  avatarDataUrl={profileAvatar}
                                  size={38}
                                  showChromeBadge
                                />
                              ) : (
                                <BrandSquircleIcon platform={device.platform} size={38} radius={10} />
                              )
                            }
                            title={device.name}
                            openLabel={t("devices.openWorkspace")}
                            onOpen={() => navigate({ page: "device", pluginId: device.pluginId, deviceId: device.id })}
                            badges={
                              <>
                                <span className={`wb-badge ${stateBadgeClass(effectiveState)}`}>
                                  <LiveStatusDot color={stateDotColor(effectiveState)} isActive={online} />
                                  <span>{stateLabel(effectiveState)}</span>
                                </span>
                                {device.stale && <span className="wb-badge is-orange">{t("devices.staleBadge")}</span>}
                              </>
                            }
                            meta={
                              <>
                                {profileName && <span className="truncate font-medium text-wb-text/80">{profileName}</span>}
                                {profileName && <span>·</span>}
                                <span className="wb-mono truncate" title={device.id}>{formattedId}</span>
                                {dims && <span>· {dims}</span>}
                                {adbHint && <span className="text-wb-orange-text truncate" title={adbHint}>· {adbHint}</span>}
                              </>
                            }
                            actions={
                              device.deletable === true ? (
                                <MacTooltip content={t("devices.deletableHint")}>
                                  <button
                                    type="button"
                                    className="wb-pill-btn is-icon-only wb-row-subtle-action wb-row-delete-muted"
                                    aria-label={t("common.remove")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setConfirmRemove(device);
                                    }}
                                  >
                                    <Trash2 size={12.5} />
                                  </button>
                                </MacTooltip>
                              ) : undefined
                            }
                          />
                        );
                      })}
                    </div>
                  </section>
                );
              })
            )}
            {isFilteringFleet && visibleTotal === 0 && (
              <div className="wb-card p-6 flex items-center justify-between gap-3">
                <div className="text-[13px] text-wb-muted">{t("devices.noMatchTitle", "No matching devices")}</div>
                <button
                  type="button"
                  className="wb-link-btn"
                  onClick={() => {
                    setFleetQuery("");
                    setFleetFilter("all");
                  }}
                >
                  {t("devices.clearFilters", "Clear filters")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <PluginProfileManagerModal
        open={Boolean(managePlugin)}
        pluginId={managePlugin?.pluginId ?? ""}
        pluginName={managePlugin ? t(`devices.pluginName_${managePlugin.pluginId}`, { defaultValue: managePlugin.name }) : ""}
        onOpenChange={(open) => {
          if (!open) setManagePlugin(null);
        }}
      />

      <MacDialog
        open={Boolean(confirmRemove)}
        onOpenChange={(open) => {
          if (!open && !removing) setConfirmRemove(null);
        }}
        title={t("devices.confirmRemoveTitle")}
        closeAriaLabel={t("common.close")}
        maxWidth={420}
        footer={
          <>
            <button type="button" className="wb-pill-btn" disabled={removing} onClick={() => setConfirmRemove(null)}>
              {t("common.cancel")}
            </button>
            <button type="button" className="wb-pill-btn is-danger" disabled={removing} onClick={() => void handleConfirmRemove()}>
              {removing ? t("common.deleting") : t("common.remove")}
            </button>
          </>
        }
      >
        <p className="m-0 text-[12.5px] text-wb-muted leading-relaxed">
          {confirmRemove
            ? t("devices.confirmRemoveBody", {
                name: confirmRemove.name,
                pluginId: confirmRemove.pluginId,
                deviceId: confirmRemove.id,
              })
            : ""}
        </p>
      </MacDialog>
    </div>
  );
}

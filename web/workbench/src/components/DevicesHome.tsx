import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight, Globe, Monitor, Plus, Smartphone, Sparkles, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isSupportedInstanceSchema } from "../lib/instance-schema.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO, PluginManifestDTO } from "../store/types.ts";
import { canUseLlm } from "../store/llmProvider.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { AnyScreenDiveOrbLogo, BrandSquircleIcon, LiveStatusDot } from "./OrbLogo.tsx";
import { MacDialog, MacTooltip } from "./ui/MacPrimitives.tsx";

function stateBadgeClass(state: string): string {
  if (state === "available") return "is-green";
  if (state === "leased") return "is-accent";
  if (state === "busy") return "is-orange";
  return "is-neutral";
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
  const {
    hydrated,
    authRequired,
    plugins,
    devices,
    settings,
    llmOnboardingDismissed,
    navigate,
    openAddDeviceModal,
    openLlmOnboarding,
    refreshDevicesAndPlugins,
    refreshSettingsAndStorage,
    addToast,
  } = useWorkbenchStore();

  useEffect(() => {
    if (!settings) void refreshSettingsAndStorage();
  }, [settings, refreshSettingsAndStorage]);

  const hasLlmKey = canUseLlm(settings?.llm);

  const [confirmRemove, setConfirmRemove] = useState<DeviceItemDTO | null>(null);
  const [removing, setRemoving] = useState(false);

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

  const orderedGroups = Array.from(grouped.entries()).sort((a, b) => Number(b[1].items.length > 0) - Number(a[1].items.length > 0));
  const onlineCount = devices.filter((d) => d.state !== "offline").length;
  const subtitle = devices.length > 0
    ? t("devices.homeSummary", { total: devices.length, online: onlineCount, plugins: grouped.size })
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
      <header className="wb-page-header">
        <div className="flex flex-col min-w-0">
          <h1 className="wb-page-title">{t("devices.title")}</h1>
          <span className="wb-page-subtitle wb-tabular">{hydrated ? subtitle : "\u00a0"}</span>
        </div>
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
                  <AnyScreenDiveOrbLogo size={46} />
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
            ) : orderedGroups.length === 0 ? (
              <div className="wb-source-empty">
                <span className="wb-source-empty-icon" aria-hidden="true"><Smartphone size={15} /></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold leading-snug">{t("devices.noPluginsTitle")}</div>
                  <div className="text-[12px] text-wb-muted mt-0.5">{t("devices.noPluginsBody")}</div>
                </div>
              </div>
            ) : (
              orderedGroups.map(([pluginId, { plugin, items }]) => {
                const canAdd = plugin ? pluginSupportsCrud(plugin) : false;
                const displayName = t(`devices.pluginName_${pluginId}`, { defaultValue: plugin?.name ?? pluginId });
                if (items.length === 0) {
                  return (
                    <section key={pluginId} aria-label={displayName}>
                      <div className="wb-source-empty">
                        <span className="wb-source-empty-icon" aria-hidden="true">{pluginEmptyIcon(pluginId)}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-[13.5px] font-semibold leading-snug">{displayName}</span>
                          </div>
                          <div className="text-[12px] text-wb-muted mt-0.5">{t("devices.emptyTitle")}</div>
                        </div>
                        {canAdd && plugin && (
                          <button type="button" className="wb-pill-btn is-compact is-primary" onClick={() => openAddDeviceModal(plugin)}>
                            <Plus size={12} />
                            <span>{t("devices.addDevice")}</span>
                          </button>
                        )}
                      </div>
                    </section>
                  );
                }

                return (
                  <section key={pluginId} aria-label={displayName}>
                    <div className="wb-section-head">
                      <h2 className="wb-section-title">{displayName}</h2>
                      <span className="wb-badge is-neutral wb-tabular">{items.length}</span>
                      {canAdd && plugin && (
                        <button
                          type="button"
                          className="ml-auto wb-pill-btn is-compact"
                          onClick={() => openAddDeviceModal(plugin)}
                        >
                          <Plus size={12} />
                          <span>{t("devices.addDevice")}</span>
                        </button>
                      )}
                    </div>

                    <div className="wb-card">
                      {items.map((device) => {
                        const online = device.state !== "offline";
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
                                ? t("devices.adbOffline")
                                : "";
                        return (
                          <DeviceRow
                            key={`${device.pluginId}:${device.id}`}
                            icon={<BrandSquircleIcon platform={device.platform} size={38} radius={10} />}
                            title={device.name}
                            openLabel={t("devices.openWorkspace")}
                            onOpen={() => navigate({ page: "device", pluginId: device.pluginId, deviceId: device.id })}
                            badges={
                              <>
                                <span className={`wb-badge ${stateBadgeClass(device.state)}`}>
                                  <LiveStatusDot color={online ? "var(--wb-green)" : "var(--wb-text-tertiary)"} isActive={online} />
                                  <span>{stateLabel(device.state)}</span>
                                </span>
                                {device.stale && <span className="wb-badge is-orange">{t("devices.staleBadge")}</span>}
                              </>
                            }
                            meta={
                              <>
                                <span className="wb-mono truncate">{device.id}</span>
                                {dims && <span>· {dims}</span>}
                                {adbHint && <span className="text-wb-orange truncate" title={adbHint}>· {adbHint}</span>}
                              </>
                            }
                            actions={
                              device.deletable === true ? (
                                <MacTooltip content={t("devices.deletableHint")}>
                                  <button
                                    type="button"
                                    className="wb-pill-btn is-icon-only is-danger wb-row-subtle-action"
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
          </div>
        )}
      </div>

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

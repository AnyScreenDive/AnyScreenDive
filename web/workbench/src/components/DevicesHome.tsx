import { useState } from "react";
import { ChevronRight, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isSupportedInstanceSchema } from "../lib/instance-schema.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO, PluginManifestDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { LiveStatusDot, PlatformBadge } from "./BrandLogo.tsx";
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

export function DevicesHome() {
  const { t } = useTranslation();
  const {
    plugins,
    devices,
    hydrated,
    refreshDevicesAndPlugins,
    openAddDeviceModal,
    navigate,
    addToast,
  } = useWorkbenchStore();

  const [refreshing, setRefreshing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<DeviceItemDTO | null>(null);
  const [removing, setRemoving] = useState(false);

  const crudPlugins = plugins.filter(pluginSupportsCrud);

  const grouped = new Map<string, { plugin: PluginManifestDTO | null; items: DeviceItemDTO[] }>();
  for (const plugin of plugins) {
    grouped.set(plugin.pluginId, { plugin, items: [] });
  }
  for (const device of devices) {
    const bucket = grouped.get(device.pluginId) ?? { plugin: null, items: [] };
    bucket.items.push(device);
    grouped.set(device.pluginId, bucket);
  }

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshDevicesAndPlugins();
    } finally {
      setRefreshing(false);
    }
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

  const stateLabel = (state: string) => {
    if (state === "available") return t("devices.stateAvailable");
    if (state === "leased") return t("devices.stateLeased");
    if (state === "busy") return t("devices.stateBusy");
    if (state === "offline") return t("devices.stateOffline");
    return state;
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-wb-canvas">
      <header className="h-[52px] px-5 flex items-center justify-between gap-3 shrink-0 border-b-[0.5px] border-wb-sep bg-wb-bar">
        <div className="min-w-0">
          <h1 className="m-0 text-[15px] font-semibold tracking-[-0.015em]">{t("devices.title")}</h1>
          <p className="m-0 text-[11.5px] text-wb-muted truncate">{t("devices.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {crudPlugins.map((plugin) => (
            <button
              key={plugin.pluginId}
              type="button"
              className="wb-pill-btn is-compact is-primary"
              onClick={() => openAddDeviceModal(plugin)}
            >
              <Plus size={12.5} />
              <span>{t("devices.addDeviceFor", { plugin: plugin.name })}</span>
            </button>
          ))}
          <MacTooltip content={t("common.refresh")}>
            <button
              type="button"
              className="wb-pill-btn is-icon-only"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              aria-label={t("common.refresh")}
            >
              <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />
            </button>
          </MacTooltip>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-5 wb-scroll-hidden">
        {!hydrated ? (
          <div className="text-[12.5px] text-wb-muted py-12 text-center">{t("common.loading")}</div>
        ) : grouped.size === 0 ? (
          <div className="wb-card px-6 py-10 text-center">
            <div className="text-[14px] font-semibold text-wb-text">{t("devices.noPluginsTitle")}</div>
            <div className="mt-1 text-[12px] text-wb-muted">{t("devices.noPluginsBody")}</div>
          </div>
        ) : (
          Array.from(grouped.entries()).map(([pluginId, { plugin, items }]) => {
            const canAdd = plugin ? pluginSupportsCrud(plugin) : false;
            return (
              <section key={pluginId}>
                <div className="wb-section-head">
                  <h2 className="wb-section-title">{plugin?.name ?? pluginId}</h2>
                  {plugin?.providerKind && (
                    <span className="wb-badge is-neutral">{plugin.providerKind}</span>
                  )}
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
                  {items.length === 0 ? (
                    <div className="px-4 py-5 text-[12px] text-wb-muted flex items-center justify-between gap-2">
                      <span>{t("devices.emptyTitle")}</span>
                      {canAdd && plugin && (
                        <button
                          type="button"
                          className="wb-pill-btn is-compact"
                          onClick={() => openAddDeviceModal(plugin)}
                        >
                          <Plus size={12} />
                          <span>{t("devices.addDevice")}</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    items.map((device) => {
                      const online = device.state !== "offline";
                      const dims =
                        device.capabilities.nativeWidth > 0 && device.capabilities.nativeHeight > 0
                          ? `${device.capabilities.nativeWidth}×${device.capabilities.nativeHeight}`
                          : "";
                      return (
                        <div
                          key={`${device.pluginId}:${device.id}`}
                          className="wb-row is-clickable"
                          onClick={() => navigate({ page: "device", pluginId: device.pluginId, deviceId: device.id })}
                        >
                          <PlatformBadge platform={device.platform} />
                          <div className="wb-row-main">
                            <div className="flex items-center gap-2 min-w-0">
                              <LiveStatusDot
                                color={online ? "var(--wb-green)" : "var(--wb-text-tertiary)"}
                                isActive={online}
                              />
                              <span className="wb-row-title truncate">{device.name}</span>
                              <span className={`wb-badge ${stateBadgeClass(device.state)}`}>
                                {stateLabel(device.state)}
                              </span>
                              {device.stale && <span className="wb-badge is-orange">{t("devices.staleBadge")}</span>}
                            </div>
                            <div className="wb-row-meta wb-mono flex items-center gap-2 flex-wrap">
                              <span>{device.pluginId}/{device.id}</span>
                              {dims && <span className="wb-tabular">· {dims}</span>}
                              {device.capabilities.codecs.length > 0 && (
                                <span>· {device.capabilities.codecs.join(", ")}</span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {device.deletable === true && (
                              <MacTooltip content={t("devices.deletableHint")}>
                                <button
                                  type="button"
                                  className="wb-pill-btn is-icon-only is-danger"
                                  aria-label={t("common.remove")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmRemove(device);
                                  }}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </MacTooltip>
                            )}
                            <ChevronRight size={15} className="text-wb-faint" />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            );
          })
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
            <button
              type="button"
              className="wb-pill-btn"
              disabled={removing}
              onClick={() => setConfirmRemove(null)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="wb-pill-btn is-danger"
              disabled={removing}
              onClick={() => void handleConfirmRemove()}
            >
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

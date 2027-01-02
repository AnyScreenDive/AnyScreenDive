import type { ReactNode } from "react";
import { ArrowLeft, SquarePen, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DeviceItemDTO } from "../store/types.ts";
import { BrandSquircleIcon, LiveStatusDot } from "./BrandLogo.tsx";
import { DeviceSkillPopover } from "./DeviceSkillPopover.tsx";
import { SessionDrawerPopover, type SessionDrawerItem } from "./SessionDrawerPopover.tsx";
import { MacSegmentedControl, MacTooltip } from "./ui/MacPrimitives.tsx";

export type DetailTab = "ai" | "tools";

export interface DeviceDetailTopbarProps<TTab extends string = DetailTab> {
  readonly device: DeviceItemDTO;
  readonly currentUrl?: string | null;
  readonly activeDetailTab: TTab;
  readonly onChangeDetailTab: (tab: TTab) => void;
  readonly secondaryTab?: { readonly id: TTab; readonly label: ReactNode };
  readonly extraTabs?: ReadonlyArray<{ readonly id: TTab; readonly label: ReactNode }>;
  readonly topbarExtra?: ReactNode;
  readonly onBack: () => void;
  readonly onRequestRemove?: () => void;
  readonly sessions: readonly SessionDrawerItem[];
  readonly activeSessionId: string;
  readonly onSwitchSession: (sessionId: string) => void;
  readonly onOpenHistory: (sessionId?: string) => void;
  readonly onNewSession: () => void;
  readonly onInsertSkill: (skillName: string) => void;
}

function formatCompactDeviceLabel(raw?: string | null): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  // Shorten embedded host:port serials like "emulator (127.0.0.1:5555)" or "Device (adb.cloud.example.com:22621)"
  const parenReplaced = s.replace(/\(([^()]*):(\d{2,5})\)/g, (_m, host: string, port: string) =>
    host.trim().length > 10 ? `(…:${port})` : `(:${port})`,
  );
  if (parenReplaced !== s) return parenReplaced;
  // Shorten bare long host:port serials while preserving the identifying port suffix.
  const bareHostPort = /^([^\s:]+):(\d{2,5})$/.exec(s);
  if (bareHostPort && bareHostPort[1]!.length > 12) return `…:${bareHostPort[2]}`;
  return s;
}

export { formatCompactDeviceLabel };

export function DeviceDetailTopbar<TTab extends string = DetailTab>(p: DeviceDetailTopbarProps<TTab>) {
  const { t } = useTranslation();
  const isOnline = p.device.state !== "offline";
  const platform = p.device.platform.toLowerCase();
  const isStageNamed = platform === "web" || platform === "desktop";
  const compactName = formatCompactDeviceLabel(p.device.name);
  const subtitle = `${p.device.name} · ${p.device.pluginId}/${p.device.id}${p.currentUrl ? ` · ${p.currentUrl}` : ""}`;

  return (
    <header
      className="wb-right-topbar @container relative z-30 h-[44px] flex items-center justify-between gap-1.5 px-2.5 border-b-[0.5px] border-wb-sep shrink-0 min-w-0"
      style={{
        background: "var(--wb-surface-bar)",
        backdropFilter: "var(--wb-glass-filter)",
        WebkitBackdropFilter: "var(--wb-glass-filter)",
        boxShadow: "inset 0 0.5px 0 var(--wb-card-specular)",
      }}
    >
      <div className="flex items-center gap-1.5 min-w-0 shrink">
        <MacTooltip content={t("viewport.backToDevices", "Back to Devices")}>
          <button
            type="button"
            className="wb-pill-btn is-icon-only shrink-0 active:scale-[0.97]"
            onClick={p.onBack}
            aria-label={t("viewport.backToDevices", "Back to Devices")}
          >
            <ArrowLeft size={12.5} />
          </button>
        </MacTooltip>
        <div className={isStageNamed ? "hidden @[620px]:flex items-center gap-1.5 shrink-0" : "hidden @[740px]:flex items-center gap-1.5 min-w-0 shrink"} title={subtitle}>
          <BrandSquircleIcon platform={p.device.platform} size={22} radius={6} />
          {!isStageNamed && (
            <span className="text-[12.5px] font-semibold tracking-[-0.015em] min-w-0 truncate max-w-[168px] text-wb-text">
              {compactName}
            </span>
          )}
          <LiveStatusDot color={isOnline ? "var(--wb-green)" : "var(--wb-text-tertiary)"} isActive={isOnline} />
        </div>
        <MacSegmentedControl
          value={p.activeDetailTab}
          onValueChange={p.onChangeDetailTab}
          ariaLabel={t("viewport.detailTabsLabel", "Workspace view")}
          className="wb-topbar-segmented shrink-0"
          options={[
            { value: "ai" as TTab, label: t("viewport.tabAutomation", "AI Automation") },
            { value: "tools" as TTab, label: t("viewport.tabTools", "Tools") },
            ...(p.secondaryTab ? [{ value: p.secondaryTab.id, label: p.secondaryTab.label }] : []),
            ...(p.extraTabs ?? []).map((tab) => ({ value: tab.id, label: tab.label })),
          ]}
        />
      </div>

      <div className="wb-topbar-right flex items-center justify-end gap-[5px] min-w-0 flex-1 overflow-visible">
        {p.activeDetailTab === "ai" && (
          <>
            <SessionDrawerPopover
              currentPluginId={p.device.pluginId}
              currentDeviceId={p.device.id}
              sessions={p.sessions}
              activeSessionId={p.activeSessionId}
              onSwitchSession={p.onSwitchSession}
              onOpenHistory={p.onOpenHistory}
            />
            <MacTooltip content={t("chat.newSessionTooltip", "Start a new chat")}>
              <button
                type="button"
                data-testid="new-session-btn"
                className="wb-pill-btn is-compact is-secondary-action shrink-0 active:scale-[0.97]"
                onClick={p.onNewSession}
                aria-label={t("chat.newSession", "New session")}
              >
                <SquarePen size={12} />
                <span className="hidden @[520px]:inline">{t("chat.newSessionShort", "New")}</span>
              </button>
            </MacTooltip>
            <DeviceSkillPopover
              pluginId={p.device.pluginId}
              platform={p.device.platform}
              onInsertSkill={p.onInsertSkill}
            />
          </>
        )}
        {p.topbarExtra}
        {p.device.deletable === true && p.onRequestRemove && (
          <MacTooltip content={t("devices.deletableHint", "Remove instance")}>
            <button
              type="button"
              className="wb-pill-btn is-icon-only is-danger shrink-0 active:scale-[0.97]"
              aria-label={t("common.remove", "Remove")}
              onClick={p.onRequestRemove}
            >
              <Trash2 size={12.5} />
            </button>
          </MacTooltip>
        )}
      </div>
    </header>
  );
}

import type { ReactNode } from "react";
import { Languages, Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../../i18n/index.ts";
import type { CapabilitiesDTO, StorageQuotaDTO } from "../../store/types.ts";
import type { ThemePreference } from "../../store/workbenchStore.ts";
import { LiveStatusDot } from "../OrbLogo.tsx";
import { MacSegmentedControl } from "../ui/MacPrimitives.tsx";
import { fmtBytes, SettingRow, SettingsSection } from "./settingsShared.tsx";

export function SettingsAppearanceSection({
  themePref,
  language,
  onThemePrefChange,
  onLanguageChange,
}: {
  readonly themePref: ThemePreference;
  readonly language: SupportedLocale;
  readonly onThemePrefChange: (next: ThemePreference) => void;
  readonly onLanguageChange: (next: SupportedLocale) => void;
}) {
  const { t } = useTranslation();

  return (
    <SettingsSection id="settings-appearance" title={t("settings.sectionAppearance")}>
      <SettingRow
        title={t("settings.themeLabel")}
        meta={t("settings.themeHint")}
        right={
          <MacSegmentedControl<ThemePreference>
            value={themePref}
            onValueChange={onThemePrefChange}
            ariaLabel={t("settings.themeLabel")}
            className="w-[220px]"
            style={{ width: 220 }}
            options={[
              {
                value: "system",
                label: (
                  <>
                    <Monitor size={11.5} />
                    <span>{t("settings.themeSystem")}</span>
                  </>
                ),
              },
              {
                value: "light",
                label: (
                  <>
                    <Sun size={11.5} />
                    <span>{t("settings.themeLight")}</span>
                  </>
                ),
              },
              {
                value: "dark",
                label: (
                  <>
                    <Moon size={11.5} />
                    <span>{t("settings.themeDark")}</span>
                  </>
                ),
              },
            ]}
          />
        }
      />
      <SettingRow
        title={t("settings.languageLabel")}
        right={
          <MacSegmentedControl<SupportedLocale>
            value={language}
            onValueChange={onLanguageChange}
            ariaLabel={t("settings.languageLabel")}
            className="w-[220px]"
            style={{ width: 220 }}
            options={[
              {
                value: "en",
                label: (
                  <>
                    <Languages size={11.5} />
                    <span>{t("common.langEn")}</span>
                  </>
                ),
              },
              { value: "zh-CN", label: t("common.langZh") },
            ]}
          />
        }
      />
    </SettingsSection>
  );
}

export function SettingsStorageSection({
  quota,
  cleaning,
  onCleanup,
  extraStorageRows,
}: {
  readonly quota?: StorageQuotaDTO;
  readonly cleaning: string | null;
  readonly onCleanup: (target: "reports" | "chat_media") => void;
  readonly extraStorageRows?: ReactNode;
}) {
  const { t } = useTranslation();
  const maxReportBytes = quota?.maxBytes ?? quota?.maxReportsBytes;
  const reportMaxRuns = quota?.maxRuns ?? 200;
  const reportRatio =
    quota?.reportsCount !== undefined && reportMaxRuns > 0
      ? Math.min(1, Math.max(0, quota.reportsCount / reportMaxRuns))
      : null;

  return (
    <SettingsSection id="settings-storage" title={t("settings.sectionStorage")}>
      <SettingRow
        title={t("settings.reportsUsage")}
        meta={
          <div className="flex flex-col gap-1.5 w-full max-w-[340px]">
            <span>{`${fmtBytes(quota?.reportsBytes)}${quota?.reportsCount !== undefined ? ` · ${quota.reportsCount} / ${reportMaxRuns}` : ""}${maxReportBytes ? ` · max ${fmtBytes(maxReportBytes)}` : ""}`}</span>
            {reportRatio !== null && (
              <div className="h-[4px] w-full rounded-full bg-wb-subtle overflow-hidden" aria-hidden="true">
                <div
                  className={`h-full rounded-full transition-[width] duration-200 ${reportRatio >= 1 ? "bg-wb-red" : reportRatio >= 0.85 ? "bg-wb-orange" : "bg-wb-accent"}`}
                  style={{ width: `${Math.round(reportRatio * 100)}%` }}
                />
              </div>
            )}
          </div>
        }
        metaClass="wb-tabular"
        right={
          <button
            type="button"
            className="wb-link-btn is-danger"
            disabled={cleaning !== null}
            onClick={() => onCleanup("reports")}
          >
            {cleaning === "reports" ? t("common.deleting") : t("settings.cleanupReports")}
          </button>
        }
      />
      <SettingRow
        title={t("settings.chatMediaUsage")}
        meta={fmtBytes(quota?.chatMediaBytes)}
        metaClass="wb-tabular"
        right={
          <button
            type="button"
            className="wb-link-btn is-danger"
            disabled={cleaning !== null}
            onClick={() => onCleanup("chat_media")}
          >
            {cleaning === "chat_media" ? t("common.deleting") : t("settings.cleanupMedia")}
          </button>
        }
      />
      <SettingRow
        title={t("settings.diskFree")}
        meta={quota?.freeDiskBytes !== undefined ? fmtBytes(quota.freeDiskBytes) : "—"}
        metaClass="wb-tabular"
      />
      {extraStorageRows}
    </SettingsSection>
  );
}

export function SettingsRuntimeSection({
  capabilities,
  coreOnline,
  runtimeExtra,
}: {
  readonly capabilities: CapabilitiesDTO | null;
  readonly coreOnline: boolean;
  readonly runtimeExtra?: ReactNode;
}) {
  const { t } = useTranslation();
  const coreVersion = capabilities?.coreVersion ?? capabilities?.version;

  return (
    <SettingsSection id="settings-runtime" title={t("settings.sectionCore")}>
      <SettingRow
        title={t("settings.coreStatus")}
        meta={coreVersion ? `v${coreVersion} · ${capabilities?.channel ?? "stable"}` : "—"}
        metaClass="wb-mono wb-tabular"
        right={
          <span className={`inline-flex items-center gap-1.5 wb-badge ${coreOnline ? "is-green" : "is-orange"}`}>
            <LiveStatusDot
              color={coreOnline ? "var(--wb-green)" : "var(--wb-orange)"}
              isActive={coreOnline}
            />
            <span>{coreOnline ? t("settings.coreConnected") : t("settings.coreDisconnected")}</span>
          </span>
        }
      />
      <SettingRow
        title={t("settings.coreChannel")}
        meta={capabilities?.channel ?? "stable"}
        metaClass="wb-mono"
      />
      {runtimeExtra}
    </SettingsSection>
  );
}

import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { SettingsPiSection, type SettingsPiSectionProps } from "./SettingsPiSection.tsx";
import { SettingsSkydiveSection, type SettingsSkydiveSectionProps } from "./SettingsSkydiveSection.tsx";

export interface SettingsLlmSectionsProps
  extends Omit<SettingsPiSectionProps, "highlighted">,
    Omit<SettingsSkydiveSectionProps, "highlighted"> {
  readonly highlightedSection: string | null;
  readonly confirmNonAdapted: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly onMarkDirty: () => void;
  readonly onSubmit: (e: FormEvent) => void;
  readonly onPersist: () => void;
  readonly onCancelNonAdapted: () => void;
}

export function SettingsLlmSections({
  highlightedSection,
  confirmNonAdapted,
  dirty,
  saving,
  onMarkDirty,
  onSubmit,
  onPersist,
  onCancelNonAdapted,
  ...rest
}: SettingsLlmSectionsProps) {
  const { t } = useTranslation();

  return (
    <form onSubmit={onSubmit} onChangeCapture={onMarkDirty} className="flex flex-col gap-6">
      <SettingsPiSection {...rest} highlighted={highlightedSection === "settings-llm"} />
      <SettingsSkydiveSection {...rest} highlighted={highlightedSection === "settings-models"} />

      {confirmNonAdapted && (
        <div className="wb-llm-amber-note !items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="font-semibold text-wb-text">{t("llm.nonAdaptedConfirmTitle")}</div>
            <div className="text-wb-muted mt-0.5">{t("llm.nonAdaptedConfirmBody")}</div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button type="button" className="wb-pill-btn is-compact" onClick={onCancelNonAdapted}>
              {t("llm.backToEdit")}
            </button>
            <button type="button" className="wb-pill-btn is-compact is-primary" disabled={saving} onClick={onPersist}>
              {saving ? t("common.saving") : t("llm.confirmContinue")}
            </button>
          </div>
        </div>
      )}

      {dirty && (
        <div
          className="sticky bottom-3 z-20 flex items-center justify-between gap-3 px-4 py-2.5 rounded-[12px] border-[0.5px] border-wb-sep"
          style={{
            background: "var(--wb-popover-bg)",
            boxShadow: "var(--wb-shadow-popover)",
          }}
        >
          <span className="text-[12px] text-wb-muted">{t("settings.unsavedChanges", "Unsaved changes")}</span>
          <button type="submit" className="wb-pill-btn is-compact is-primary" disabled={saving}>
            {saving ? t("common.saving") : t("settings.saveLlm")}
          </button>
        </div>
      )}
    </form>
  );
}

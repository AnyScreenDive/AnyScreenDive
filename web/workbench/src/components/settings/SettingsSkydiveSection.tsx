import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../../i18n/index.ts";
import {
  formatProbeError,
  SKYDIVE_PROVIDER_OPTIONS,
  type SkydiveDialectKind,
  type SkydiveProviderKind,
} from "../../lib/llmCatalog.ts";
import type { LlmTestTargetDTO } from "../../store/types.ts";
import { ModelComboboxField } from "../ModelComboboxField.tsx";
import { MacSegmentedControl, MacSelect, MacSwitch } from "../ui/MacPrimitives.tsx";
import { SettingRow, SettingsSection } from "./settingsShared.tsx";

export interface SettingsSkydiveSectionProps {
  readonly language: SupportedLocale;
  readonly highlighted: boolean;
  readonly baseUrl: string;
  readonly shareSkydive: boolean;
  readonly skydiveProvider: SkydiveProviderKind;
  readonly effectiveSkyProvider: SkydiveProviderKind;
  readonly skydiveBaseUrl: string;
  readonly skydiveApiKeyDraft: string;
  readonly hasSkydiveApiKey: boolean;
  readonly skydiveModel: string;
  readonly skydiveDialect: SkydiveDialectKind;
  readonly skydiveAdapted: boolean;
  readonly skyChoiceItems: readonly { id: string }[];
  readonly piFetching: boolean;
  readonly piFetchFailed: boolean;
  readonly skyFetching: boolean;
  readonly skyFetchFailed: boolean;
  readonly testingSky: boolean;
  readonly skyTestResult: LlmTestTargetDTO | null;
  readonly statefulKvCache: boolean;
  readonly onTestTarget: (target: "pi" | "skydive") => void;
  readonly onFetchModels: (target: "pi" | "skydive") => void;
  readonly onShareSkydiveChange: (checked: boolean) => void;
  readonly onSkydiveProviderChange: (next: SkydiveProviderKind) => void;
  readonly onSkydiveBaseUrlChange: (val: string) => void;
  readonly onSkydiveApiKeyChange: (val: string) => void;
  readonly onSkydiveModelChange: (val: string) => void;
  readonly onStatefulKvCacheChange: (checked: boolean) => void;
  readonly onDialectOverrideChange: (dialect: SkydiveDialectKind) => void;
}

export function SettingsSkydiveSection({
  language,
  highlighted,
  baseUrl,
  shareSkydive,
  skydiveProvider,
  effectiveSkyProvider,
  skydiveBaseUrl,
  skydiveApiKeyDraft,
  hasSkydiveApiKey,
  skydiveModel,
  skydiveDialect,
  skydiveAdapted,
  skyChoiceItems,
  piFetching,
  piFetchFailed,
  skyFetching,
  skyFetchFailed,
  testingSky,
  skyTestResult,
  statefulKvCache,
  onTestTarget,
  onFetchModels,
  onShareSkydiveChange,
  onSkydiveProviderChange,
  onSkydiveBaseUrlChange,
  onSkydiveApiKeyChange,
  onSkydiveModelChange,
  onStatefulKvCacheChange,
  onDialectOverrideChange,
}: SettingsSkydiveSectionProps) {
  const { t } = useTranslation();

  return (
    <SettingsSection
      id="settings-models"
      title={t("llm.skydiveCardTitle")}
      highlighted={highlighted}
      allowOverflow
      extra={
        <button
          type="button"
          data-testid="settings-test-skydive"
          className="wb-pill-btn is-compact"
          disabled={testingSky}
          onClick={() => onTestTarget("skydive")}
        >
          {testingSky && <Loader2 size={12} className="wb-spin" />}
          <span>{testingSky ? t("llm.testing") : t("llm.testOnly")}</span>
        </button>
      }
    >
      <SettingRow
        title={t("llm.shareEndpointLabel")}
        meta={t("settings.skydiveModelHint")}
        right={
          <MacSwitch
            checked={shareSkydive}
            onCheckedChange={onShareSkydiveChange}
            ariaLabel={t("llm.shareEndpointLabel")}
          />
        }
      />
      {!shareSkydive && (
        <>
          <SettingRow
            title={t("llm.protocolLabel")}
            right={
              <MacSelect
                style={{ width: 220 }}
                ariaLabel={t("llm.protocolLabel")}
                value={skydiveProvider}
                onValueChange={(v) => onSkydiveProviderChange(v as SkydiveProviderKind)}
                options={SKYDIVE_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              />
            }
          />
          <SettingRow
            title={t("settings.skydiveBaseUrl")}
            right={
              <input
                type="url"
                className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
                placeholder={baseUrl || "https://api.deepseek.com/v1"}
                value={skydiveBaseUrl}
                onChange={(e) => onSkydiveBaseUrlChange(e.target.value)}
                onBlur={() => {
                  if (skydiveBaseUrl.trim()) onFetchModels("skydive");
                }}
              />
            }
          />
          <SettingRow
            title={
              <div className="wb-row-title-line">
                <span className="wb-row-title">{t("settings.skydiveApiKey")}</span>
                <span className={`wb-badge ${effectiveSkyProvider === "ollama" || hasSkydiveApiKey ? "is-green" : "is-neutral"}`}>
                  {effectiveSkyProvider === "ollama"
                    ? t("settings.llmApiKeyOptionalOllama")
                    : hasSkydiveApiKey
                      ? t("settings.llmApiKeySet")
                      : t("settings.llmApiKeyUnset")}
                </span>
              </div>
            }
            right={
              <input
                type="password"
                autoComplete="new-password"
                className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
                placeholder={hasSkydiveApiKey ? "••••••••" : effectiveSkyProvider === "ollama" ? "" : "sk-..."}
                value={skydiveApiKeyDraft}
                onChange={(e) => onSkydiveApiKeyChange(e.target.value)}
                onBlur={() => {
                  if (skydiveApiKeyDraft.trim() && skydiveBaseUrl.trim()) onFetchModels("skydive");
                }}
              />
            }
          />
        </>
      )}
      <SettingRow
        title={t("settings.skydiveModel")}
        right={
          <div className="w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0">
            <ModelComboboxField
              value={skydiveModel}
              onChange={onSkydiveModelChange}
              models={skyChoiceItems}
              loading={shareSkydive ? piFetching : skyFetching}
              fetchFailed={shareSkydive ? piFetchFailed : skyFetchFailed}
              onFetchModels={() => onFetchModels(shareSkydive ? "pi" : "skydive")}
              placeholder={t("llm.modelPlaceholder")}
              testId="settings-skydive-model"
              fetchTestId="settings-skydive-fetch"
            />
          </div>
        }
      />
      {skydiveModel.trim() && !skydiveAdapted && (
        <div className="px-4 py-2.5 border-t-[0.5px] border-wb-sep">
          <div className="wb-llm-amber-note">
            <AlertTriangle size={14} className="text-wb-orange shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-wb-text">{t("llm.nonAdaptedTitle")}</div>
              <div className="text-wb-muted mt-0.5">{t("llm.nonAdaptedBody")}</div>
            </div>
          </div>
        </div>
      )}
      {skyTestResult && (
        <div className="px-4 py-2.5 border-t-[0.5px] border-wb-sep bg-wb-subtle/20 text-[12px]">
          {skyTestResult.ok ? (
            <span className="inline-flex items-center gap-1.5 text-wb-green font-medium wb-tabular">
              <CheckCircle2 size={13} />
              <span>{t("llm.visionVerifiedMs", { ms: skyTestResult.latencyMs })}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-wb-red font-medium">
              <AlertTriangle size={13} />
              <span>{formatProbeError(skyTestResult, language)}</span>
            </span>
          )}
        </div>
      )}
      <div className="px-4 py-2.5 border-t-[0.5px] border-wb-sep">
        <details className="wb-details">
          <summary>{t("settings.advancedOptions", "Advanced options")}</summary>
          <div className="mt-2 -mx-4 border-t-[0.5px] border-wb-sep">
            <SettingRow
              title={t("settings.statefulKvCache")}
              meta={t("settings.statefulKvCacheHint")}
              right={
                <MacSwitch
                  checked={statefulKvCache}
                  onCheckedChange={onStatefulKvCacheChange}
                  ariaLabel={t("settings.statefulKvCache")}
                />
              }
            />
            <SettingRow
              title={t("settings.skydiveDialect")}
              right={
                <MacSegmentedControl<SkydiveDialectKind>
                  value={skydiveDialect}
                  onValueChange={onDialectOverrideChange}
                  ariaLabel={t("settings.skydiveDialect")}
                  className="w-[220px]"
                  style={{ width: 220 }}
                  options={[
                    { value: "deepseek", label: t("settings.dialectDeepseek") },
                    { value: "qwen4", label: t("settings.dialectQwen4") },
                  ]}
                />
              }
            />
          </div>
        </details>
      </div>
    </SettingsSection>
  );
}

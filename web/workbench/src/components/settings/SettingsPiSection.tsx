import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../../i18n/index.ts";
import { formatProbeError, PI_PROVIDER_OPTIONS, type PiProviderKind } from "../../lib/llmCatalog.ts";
import type { LlmTestTargetDTO } from "../../store/types.ts";
import { ModelComboboxField } from "../ModelComboboxField.tsx";
import { MacSelect } from "../ui/MacPrimitives.tsx";
import { SettingRow, SettingsSection } from "./settingsShared.tsx";

export interface SettingsPiSectionProps {
  readonly language: SupportedLocale;
  readonly highlighted: boolean;
  readonly provider: PiProviderKind;
  readonly baseUrl: string;
  readonly apiKeyDraft: string;
  readonly hasDefaultApiKey: boolean;
  readonly keyOptional: boolean;
  readonly piModel: string;
  readonly piThinkingLevel: string;
  readonly piChoiceItems: readonly { id: string }[];
  readonly piFetching: boolean;
  readonly piFetchFailed: boolean;
  readonly testingPi: boolean;
  readonly piTestResult: LlmTestTargetDTO | null;
  readonly onTestTarget: (target: "pi" | "skydive") => void;
  readonly onFetchModels: (target: "pi" | "skydive") => void;
  readonly onSchedulePasteFetch: (target: "pi" | "skydive") => void;
  readonly onPiProviderChange: (next: PiProviderKind) => void;
  readonly onBaseUrlChange: (val: string) => void;
  readonly onApiKeyChange: (val: string) => void;
  readonly onPiModelChange: (val: string) => void;
  readonly onPiThinkingLevelChange: (val: string) => void;
}

export function SettingsPiSection({
  language,
  highlighted,
  provider,
  baseUrl,
  apiKeyDraft,
  hasDefaultApiKey,
  keyOptional,
  piModel,
  piThinkingLevel,
  piChoiceItems,
  piFetching,
  piFetchFailed,
  testingPi,
  piTestResult,
  onTestTarget,
  onFetchModels,
  onSchedulePasteFetch,
  onPiProviderChange,
  onBaseUrlChange,
  onApiKeyChange,
  onPiModelChange,
  onPiThinkingLevelChange,
}: SettingsPiSectionProps) {
  const { t } = useTranslation();

  return (
    <SettingsSection
      id="settings-llm"
      title={t("llm.piCardTitle")}
      highlighted={highlighted}
      allowOverflow
      extra={
        <button
          type="button"
          data-testid="settings-test-pi"
          className="wb-pill-btn is-compact"
          disabled={testingPi}
          onClick={() => onTestTarget("pi")}
        >
          {testingPi && <Loader2 size={12} className="wb-spin" />}
          <span>{testingPi ? t("llm.testing") : t("llm.testOnly")}</span>
        </button>
      }
    >
      <SettingRow
        title={t("llm.protocolLabel")}
        right={
          <MacSelect
            style={{ width: 220 }}
            ariaLabel={t("llm.protocolLabel")}
            value={provider}
            onValueChange={(v) => onPiProviderChange(v as PiProviderKind)}
            options={PI_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
          />
        }
      />
      <SettingRow
        title={t("settings.llmBaseUrl")}
        meta={t("settings.llmBaseUrlHint")}
        right={
          <input
            type="url"
            className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
            placeholder={PI_PROVIDER_OPTIONS.find((o) => o.value === provider)?.defaultBaseUrl ?? "https://api.openai.com/v1"}
            value={baseUrl}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            onBlur={() => {
              if (baseUrl.trim() && (hasDefaultApiKey || apiKeyDraft.trim() || provider === "ollama")) {
                onFetchModels("pi");
              }
            }}
          />
        }
      />
      <SettingRow
        title={
          <div className="wb-row-title-line">
            <span className="wb-row-title">{t("settings.llmApiKey")}</span>
            <span className={`wb-badge ${keyOptional || hasDefaultApiKey ? "is-green" : "is-neutral"}`}>
              {keyOptional
                ? t("settings.llmApiKeyOptionalOllama")
                : hasDefaultApiKey
                  ? t("settings.llmApiKeySet")
                  : t("settings.llmApiKeyUnset")}
            </span>
          </div>
        }
        meta={t("settings.llmApiKeyHint")}
        right={
          <input
            type="password"
            autoComplete="new-password"
            className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
            placeholder={hasDefaultApiKey ? "••••••••" : keyOptional ? "" : "sk-..."}
            value={apiKeyDraft}
            onChange={(e) => onApiKeyChange(e.target.value)}
            onBlur={() => {
              if (apiKeyDraft.trim() && baseUrl.trim()) onFetchModels("pi");
            }}
            onPaste={() => {
              if (baseUrl.trim()) onSchedulePasteFetch("pi");
            }}
          />
        }
      />
      <SettingRow
        title={t("settings.piModel")}
        meta={t("settings.piModelHint")}
        right={
          <div className="w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0">
            <ModelComboboxField
              value={piModel}
              onChange={onPiModelChange}
              models={piChoiceItems}
              loading={piFetching}
              fetchFailed={piFetchFailed}
              onFetchModels={() => onFetchModels("pi")}
              placeholder={t("llm.modelPlaceholder")}
              testId="settings-pi-model"
              fetchTestId="settings-pi-fetch"
            />
          </div>
        }
      />
      <SettingRow
        title={t("settings.piThinkingLevel")}
        right={
          <MacSelect
            style={{ width: 220 }}
            ariaLabel={t("settings.piThinkingLevel")}
            value={piThinkingLevel}
            onValueChange={onPiThinkingLevelChange}
            options={[
              { value: "off", label: t("settings.thinkingOff") },
              { value: "minimal", label: t("settings.thinkingMinimal") },
              { value: "low", label: t("settings.thinkingLow") },
              { value: "medium", label: t("settings.thinkingMedium") },
              { value: "high", label: t("settings.thinkingHigh") },
              { value: "xhigh", label: t("settings.thinkingXHigh") },
            ]}
          />
        }
      />
      {piTestResult && (
        <div className="px-4 py-2.5 border-t-[0.5px] border-wb-sep bg-wb-subtle/20 text-[12px]">
          {piTestResult.ok ? (
            <span className="inline-flex items-center gap-1.5 text-wb-green font-medium wb-tabular">
              <CheckCircle2 size={13} />
              <span>{t("llm.connectedMs", { ms: piTestResult.latencyMs })}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-wb-red font-medium">
              <AlertTriangle size={13} />
              <span>{formatProbeError(piTestResult, language)}</span>
            </span>
          )}
        </div>
      )}
    </SettingsSection>
  );
}

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Languages, Monitor, Moon, Sun, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../i18n/index.ts";
import { coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore, type ThemePreference } from "../store/workbenchStore.ts";
import { LiveStatusDot } from "./BrandLogo.tsx";
import { MacSegmentedControl, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

function fmtBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section>
      <div className="wb-section-head">
        <h2 className="wb-section-title">{title}</h2>
      </div>
      <div className="wb-card">{children}</div>
    </section>
  );
}

function SettingRow({
  title,
  meta,
  right,
}: {
  readonly title: ReactNode;
  readonly meta?: ReactNode;
  readonly right?: ReactNode;
}) {
  return (
    <div className="wb-row">
      <div className="wb-row-main">
        <div className="wb-row-title">{title}</div>
        {meta && <div className="wb-row-meta">{meta}</div>}
      </div>
      {right}
    </div>
  );
}

export function SettingsView() {
  const { t } = useTranslation();
  const {
    capabilities,
    wsConnected,
    settings,
    storage,
    themePref,
    language,
    setThemePref,
    setLanguage,
    refreshSettingsAndStorage,
    addToast,
  } = useWorkbenchStore();

  const [provider, setProvider] = useState("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [statefulKvCache, setStatefulKvCache] = useState(false);
  const [piModel, setPiModel] = useState("");
  const [piThinkingLevel, setPiThinkingLevel] = useState("medium");
  const [skydiveModel, setSkydiveModel] = useState("");
  const [skydiveBaseUrl, setSkydiveBaseUrl] = useState("");
  const [skydiveApiKeyDraft, setSkydiveApiKeyDraft] = useState("");
  const [skydiveDialect, setSkydiveDialect] = useState<"deepseek" | "qwen4">("deepseek");
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState<string | null>(null);

  useEffect(() => {
    void refreshSettingsAndStorage();
  }, [refreshSettingsAndStorage]);

  useEffect(() => {
    if (!settings?.llm) return;
    const llm = settings.llm;
    const def = llm.default;
    const pi = llm.pi;
    const sk = llm.skydive;
    setProvider(def?.provider ?? llm.provider ?? "openai-compatible");
    setBaseUrl(def?.baseUrl ?? llm.baseUrl ?? "");
    setStatefulKvCache((def?.statefulKvCache ?? llm.statefulKvCache) === true);
    setPiModel(pi?.model ?? llm.piModel ?? def?.model ?? "");
    setPiThinkingLevel(pi?.thinkingLevel ?? llm.piThinkingLevel ?? "high");
    setSkydiveModel(sk?.model ?? llm.skydiveModel ?? "");
    setSkydiveBaseUrl(sk?.baseUrl ?? llm.skydiveBaseUrl ?? "");
    setSkydiveDialect((sk?.dialect ?? llm.skydiveDialect) === "qwen4" ? "qwen4" : "deepseek");
  }, [settings]);

  const handleSaveLlm = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const defPatch: Record<string, unknown> = {
        provider,
        baseUrl: baseUrl.trim(),
        model: piModel.trim() || skydiveModel.trim() || "gpt-4o",
        statefulKvCache,
      };
      if (apiKeyDraft.trim()) defPatch.apiKey = apiKeyDraft.trim();

      const piPatch: Record<string, unknown> = {
        ...defPatch,
        model: piModel.trim() || String(defPatch.model),
        thinkingLevel: piThinkingLevel,
      };
      const skydivePatch: Record<string, unknown> = {
        provider,
        baseUrl: skydiveBaseUrl.trim() || baseUrl.trim(),
        model: skydiveModel.trim() || String(defPatch.model),
        statefulKvCache,
        dialect: skydiveDialect,
      };
      if (skydiveApiKeyDraft.trim()) skydivePatch.apiKey = skydiveApiKeyDraft.trim();

      await coreApi.patchSettings({
        llm: { default: defPatch, pi: piPatch, skydive: skydivePatch },
      });
      setApiKeyDraft("");
      setSkydiveApiKeyDraft("");
      await refreshSettingsAndStorage();
      addToast("success", t("settings.saved"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleCleanup = async (target: "reports" | "chat_media") => {
    setCleaning(target);
    try {
      const res = await coreApi.cleanupStorage(target);
      await refreshSettingsAndStorage();
      addToast("success", t("settings.cleanupDone", { size: fmtBytes(res.reclaimedBytes) }));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("settings.cleanupFailed"));
    } finally {
      setCleaning(null);
    }
  };

  const quota = storage ?? settings?.storage;
  const hasDefaultApiKey = Boolean(settings?.llm.default?.hasApiKey ?? settings?.llm.hasApiKey);
  const hasSkydiveApiKey = Boolean(settings?.llm.skydive?.hasApiKey ?? settings?.llm.hasSkydiveApiKey);
  const maxReportBytes = quota?.maxBytes ?? quota?.maxReportsBytes;

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-wb-canvas">
      <header className="h-[52px] px-5 flex items-center justify-between gap-3 shrink-0 border-b-[0.5px] border-wb-sep bg-wb-bar">
        <div className="min-w-0">
          <h1 className="m-0 text-[15px] font-semibold">{t("settings.title")}</h1>
          <p className="m-0 text-[11.5px] text-wb-muted truncate">{t("settings.subtitle")}</p>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 wb-scroll-hidden">
        <div className="max-w-[760px] flex flex-col gap-5 pb-6">
          <Section title={t("settings.sectionAppearance")}>
            <SettingRow
              title={t("settings.themeLabel")}
              right={
                <MacSegmentedControl<ThemePreference>
                  value={themePref}
                  onValueChange={setThemePref}
                  ariaLabel={t("settings.themeLabel")}
                  options={[
                    { value: "system", label: <span className="inline-flex items-center gap-1"><Monitor size={11.5} />{t("settings.themeSystem")}</span> },
                    { value: "light", label: <span className="inline-flex items-center gap-1"><Sun size={11.5} />{t("settings.themeLight")}</span> },
                    { value: "dark", label: <span className="inline-flex items-center gap-1"><Moon size={11.5} />{t("settings.themeDark")}</span> },
                  ]}
                />
              }
            />
            <SettingRow
              title={t("settings.languageLabel")}
              right={
                <MacSegmentedControl<SupportedLocale>
                  value={language}
                  onValueChange={setLanguage}
                  ariaLabel={t("settings.languageLabel")}
                  options={[
                    { value: "en", label: <span className="inline-flex items-center gap-1"><Languages size={11.5} />{t("common.langEn")}</span> },
                    { value: "zh-CN", label: t("common.langZh") },
                  ]}
                />
              }
            />
          </Section>

          <form onSubmit={(e) => void handleSaveLlm(e)} className="flex flex-col gap-5">
            <Section title={t("settings.sectionLlm")}>
              <SettingRow
                title={t("settings.llmProvider")}
                right={
                  <MacSelect
                    value={provider}
                    onValueChange={setProvider}
                    ariaLabel={t("settings.llmProvider")}
                    options={[
                      { value: "openai-compatible", label: "OpenAI-Compatible" },
                      { value: "anthropic", label: "Anthropic" },
                      { value: "deepseek", label: "DeepSeek" },
                      { value: "ollama", label: "Ollama" },
                    ]}
                  />
                }
              />
              <div className="wb-row flex-col items-stretch gap-1.5">
                <div className="wb-row-title">{t("settings.llmBaseUrl")}</div>
                <div className="wb-row-meta">{t("settings.llmBaseUrlHint")}</div>
                <input
                  type="url"
                  className="wb-input wb-mono mt-1"
                  placeholder="https://api.openai.com/v1"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </div>
              <div className="wb-row flex-col items-stretch gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="wb-row-title">{t("settings.llmApiKey")}</span>
                  <span className={`wb-badge ${hasDefaultApiKey ? "is-green" : "is-neutral"}`}>
                    {hasDefaultApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                  </span>
                </div>
                <div className="wb-row-meta">{t("settings.llmApiKeyHint")}</div>
                <input
                  type="password"
                  autoComplete="new-password"
                  className="wb-input wb-mono mt-1"
                  placeholder={hasDefaultApiKey ? "••••••••" : "sk-..."}
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                />
              </div>
              <SettingRow
                title={t("settings.statefulKvCache")}
                meta={t("settings.statefulKvCacheHint")}
                right={
                  <MacSwitch
                    checked={statefulKvCache}
                    onCheckedChange={setStatefulKvCache}
                    ariaLabel={t("settings.statefulKvCache")}
                  />
                }
              />
            </Section>

            <Section title={t("settings.sectionModels")}>
              <div className="wb-row flex-col items-stretch gap-1.5">
                <div className="wb-row-title">{t("settings.piModel")}</div>
                <div className="wb-row-meta">{t("settings.piModelHint")}</div>
                <input
                  type="text"
                  className="wb-input wb-mono mt-1"
                  placeholder="deepseek-chat"
                  value={piModel}
                  onChange={(e) => setPiModel(e.target.value)}
                />
              </div>
              <SettingRow
                title={t("settings.piThinkingLevel")}
                right={
                  <MacSelect
                    value={piThinkingLevel}
                    onValueChange={setPiThinkingLevel}
                    ariaLabel={t("settings.piThinkingLevel")}
                    options={[
                      { value: "off", label: t("settings.thinkingOff") },
                      { value: "minimal", label: t("settings.thinkingMinimal") },
                      { value: "low", label: t("settings.thinkingLow") },
                      { value: "medium", label: t("settings.thinkingMedium") },
                      { value: "high", label: t("settings.thinkingHigh") },
                    ]}
                  />
                }
              />
              <div className="wb-row flex-col items-stretch gap-1.5">
                <div className="wb-row-title">{t("settings.skydiveModel")}</div>
                <div className="wb-row-meta">{t("settings.skydiveModelHint")}</div>
                <input
                  type="text"
                  className="wb-input wb-mono mt-1"
                  placeholder="qwen-vl-max"
                  value={skydiveModel}
                  onChange={(e) => setSkydiveModel(e.target.value)}
                />
              </div>
              <SettingRow
                title={t("settings.skydiveDialect")}
                right={
                  <MacSegmentedControl<"deepseek" | "qwen4">
                    value={skydiveDialect}
                    onValueChange={setSkydiveDialect}
                    ariaLabel={t("settings.skydiveDialect")}
                    options={[
                      { value: "deepseek", label: t("settings.dialectDeepseek") },
                      { value: "qwen4", label: t("settings.dialectQwen4") },
                    ]}
                  />
                }
              />
              <div className="wb-row flex-col items-stretch gap-1.5">
                <div className="wb-row-title">{t("settings.skydiveBaseUrl")}</div>
                <input
                  type="url"
                  className="wb-input wb-mono"
                  placeholder="https://api.example.org/v1"
                  value={skydiveBaseUrl}
                  onChange={(e) => setSkydiveBaseUrl(e.target.value)}
                />
              </div>
              <div className="wb-row flex-col items-stretch gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="wb-row-title">{t("settings.skydiveApiKey")}</span>
                  <span className={`wb-badge ${hasSkydiveApiKey ? "is-green" : "is-neutral"}`}>
                    {hasSkydiveApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                  </span>
                </div>
                <input
                  type="password"
                  autoComplete="new-password"
                  className="wb-input wb-mono"
                  placeholder="sk-..."
                  value={skydiveApiKeyDraft}
                  onChange={(e) => setSkydiveApiKeyDraft(e.target.value)}
                />
              </div>
              <div className="wb-row justify-end bg-wb-bar">
                <button type="submit" className="wb-pill-btn is-primary" disabled={saving}>
                  {saving ? t("common.saving") : t("settings.saveLlm")}
                </button>
              </div>
            </Section>
          </form>

          <Section title={t("settings.sectionStorage")}>
            <SettingRow
              title={t("settings.reportsUsage")}
              meta={
                <span className="wb-tabular">
                  {fmtBytes(quota?.reportsBytes)}
                  {quota?.reportsCount !== undefined ? ` · ${quota.reportsCount} / ${quota.maxRuns ?? 200}` : ""}
                  {maxReportBytes ? ` · max ${fmtBytes(maxReportBytes)}` : ""}
                </span>
              }
              right={
                <button
                  type="button"
                  className="wb-pill-btn is-compact is-danger"
                  disabled={cleaning !== null}
                  onClick={() => void handleCleanup("reports")}
                >
                  <Trash2 size={12} />
                  <span>{t("settings.cleanupReports")}</span>
                </button>
              }
            />
            <SettingRow
              title={t("settings.chatMediaUsage")}
              meta={<span className="wb-tabular">{fmtBytes(quota?.chatMediaBytes)}</span>}
              right={
                <button
                  type="button"
                  className="wb-pill-btn is-compact is-danger"
                  disabled={cleaning !== null}
                  onClick={() => void handleCleanup("chat_media")}
                >
                  <Trash2 size={12} />
                  <span>{t("settings.cleanupMedia")}</span>
                </button>
              }
            />
            <SettingRow
              title={t("settings.diskFree")}
              meta={<span className="wb-tabular">{quota?.freeDiskBytes !== undefined ? fmtBytes(quota.freeDiskBytes) : "—"}</span>}
            />
          </Section>

          <Section title={t("settings.sectionCore")}>
            <SettingRow
              title={t("settings.coreStatus")}
              right={
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium">
                  <LiveStatusDot color={wsConnected ? "var(--wb-green)" : "var(--wb-orange)"} isActive={wsConnected} />
                  <span>{wsConnected ? t("settings.coreConnected") : t("settings.coreDisconnected")}</span>
                </span>
              }
            />
            <SettingRow title={t("settings.coreVersion")} meta={<span className="wb-mono">{capabilities?.version ?? "—"}</span>} />
            <SettingRow title={t("settings.coreChannel")} meta={<span className="wb-mono">{capabilities?.channel ?? "stable"}</span>} />
          </Section>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Languages, Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../i18n/index.ts";
import { coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore, type ThemePreference } from "../store/workbenchStore.ts";
import { LiveStatusDot } from "./OrbLogo.tsx";
import { MacSegmentedControl, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

const fmtBytes = (b?: number) =>
  !b || !Number.isFinite(b) || b <= 0 ? "0 MB" : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;

function Section({ id, title, extra, children }: { readonly id: string; readonly title: string; readonly extra?: ReactNode; readonly children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-4">
      <div className="wb-section-head">
        <h2 className="wb-section-title">{title}</h2>
        {extra && <div className="ml-auto flex items-center gap-1.5">{extra}</div>}
      </div>
      <div className="wb-card">{children}</div>
    </section>
  );
}

function SettingRow({ title, meta, metaClass = "", right }: { readonly title: ReactNode; readonly meta?: ReactNode; readonly metaClass?: string; readonly right?: ReactNode }) {
  return (
    <div className="wb-row">
      <div className="wb-row-main">
        {typeof title === "string" ? <div className="wb-row-title">{title}</div> : title}
        {meta && <div className={`wb-row-meta ${metaClass}`}>{meta}</div>}
      </div>
      {right}
    </div>
  );
}

export function SettingsView() {
  const { t } = useTranslation();
  const {
    capabilities, wsConnected, settings, storage, themePref, language,
    setThemePref, setLanguage, refreshSettingsAndStorage, addToast,
  } = useWorkbenchStore();

  const [provider, setProvider] = useState("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [statefulKvCache, setStatefulKvCache] = useState(false);
  const [piModel, setPiModel] = useState("");
  const [piThinkingLevel, setPiThinkingLevel] = useState("high");
  const [skydiveModel, setSkydiveModel] = useState("");
  const [skydiveBaseUrl, setSkydiveBaseUrl] = useState("");
  const [skydiveApiKeyDraft, setSkydiveApiKeyDraft] = useState("");
  const [skydiveDialect, setSkydiveDialect] = useState<"deepseek" | "qwen4">("deepseek");
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState("settings-appearance");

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

  const indexGroups = useMemo(
    () => [
      { id: "settings-appearance", label: t("settings.navAppearance") },
      { id: "settings-llm", label: t("settings.navProviders") },
      { id: "settings-models", label: t("settings.navModels") },
      { id: "settings-storage", label: t("settings.navStorage") },
      { id: "settings-runtime", label: t("settings.navRuntime") },
    ],
    [t],
  );

  const jumpTo = (id: string) => {
    setActiveGroup(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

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

      await coreApi.patchSettings({ llm: { default: defPatch, pi: piPatch, skydive: skydivePatch } });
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
  const hasDefaultApiKey = Boolean(settings?.llm?.default?.hasApiKey ?? settings?.llm?.hasApiKey);
  const hasSkydiveApiKey = Boolean(settings?.llm?.skydive?.hasApiKey ?? settings?.llm?.hasSkydiveApiKey);
  const maxReportBytes = quota?.maxBytes ?? quota?.maxReportsBytes;
  const coreOnline = wsConnected && Boolean(capabilities);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <header className="wb-page-header">
        <div className="flex flex-col min-w-0">
          <h1 className="wb-page-title">{t("settings.title")}</h1>
          <span className="wb-page-subtitle">{t("settings.subtitle")}</span>
        </div>
      </header>
      <nav className="wb-settings-index wb-scroll-hidden" aria-label={t("settings.title")}>
        <div className="wb-settings-index-inner">
          {indexGroups.map((g) => (
            <button key={g.id} type="button" className={`wb-index-btn${activeGroup === g.id ? " is-active" : ""}`} onClick={() => jumpTo(g.id)}>
              {g.label}
            </button>
          ))}
        </div>
      </nav>
      <div className="wb-scroll-page wb-scroll-hidden">
        <div className="wb-settings-layout pb-8">
          <nav className="wb-settings-rail" aria-label={t("settings.title")}>
            {indexGroups.map((g) => (
              <button key={g.id} type="button" className={`wb-index-btn${activeGroup === g.id ? " is-active" : ""}`} onClick={() => jumpTo(g.id)}>
                {g.label}
              </button>
            ))}
          </nav>

          <div className="wb-settings-main">
            <Section id="settings-appearance" title={t("settings.sectionAppearance")}>
              <SettingRow
                title={t("settings.themeLabel")}
                meta={t("settings.themeHint")}
                right={
                  <MacSegmentedControl<ThemePreference>
                    value={themePref}
                    onValueChange={setThemePref}
                    ariaLabel={t("settings.themeLabel")}
                    style={{ minWidth: 236 }}
                    options={[
                      { value: "system", label: <><Monitor size={11.5} /><span>{t("settings.themeSystem")}</span></> },
                      { value: "light", label: <><Sun size={11.5} /><span>{t("settings.themeLight")}</span></> },
                      { value: "dark", label: <><Moon size={11.5} /><span>{t("settings.themeDark")}</span></> },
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
                    style={{ minWidth: 180 }}
                    options={[
                      { value: "en", label: <><Languages size={11.5} /><span>{t("common.langEn")}</span></> },
                      { value: "zh-CN", label: t("common.langZh") },
                    ]}
                  />
                }
              />
            </Section>

            <form onSubmit={(e) => void handleSaveLlm(e)} className="flex flex-col gap-6">
              <Section id="settings-llm" title={t("settings.sectionLlm")}>
                <SettingRow
                  title={t("settings.llmProvider")}
                  right={
                    <MacSelect
                      style={{ width: 200 }}
                      ariaLabel={t("settings.llmProvider")}
                      value={provider}
                      onValueChange={setProvider}
                      options={[
                        { value: "openai-compatible", label: "OpenAI-Compatible" },
                        { value: "anthropic", label: "Anthropic" },
                        { value: "deepseek", label: "DeepSeek" },
                        { value: "ollama", label: "Ollama" },
                      ]}
                    />
                  }
                />
                <SettingRow
                  title={t("settings.llmBaseUrl")}
                  meta={t("settings.llmBaseUrlHint")}
                  right={
                    <input
                      type="url"
                      className="wb-input wb-mono !w-[280px]"
                      placeholder="https://api.openai.com/v1"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={
                    <div className="wb-row-title-line">
                      <span className="wb-row-title">{t("settings.llmApiKey")}</span>
                      <span className={`wb-badge ${hasDefaultApiKey ? "is-green" : "is-neutral"}`}>
                        {hasDefaultApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                      </span>
                    </div>
                  }
                  meta={t("settings.llmApiKeyHint")}
                  right={
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="wb-input wb-mono !w-[220px]"
                      placeholder={hasDefaultApiKey ? "••••••••" : "sk-..."}
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                    />
                  }
                />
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

              <Section
                id="settings-models"
                title={t("settings.sectionModels")}
                extra={
                  <button type="submit" className="wb-pill-btn is-compact is-primary" disabled={saving}>
                    {saving ? t("common.saving") : t("settings.saveLlm")}
                  </button>
                }
              >
                <SettingRow
                  title={t("settings.piModel")}
                  meta={t("settings.piModelHint")}
                  right={
                    <input
                      type="text"
                      className="wb-input wb-mono !w-[240px]"
                      placeholder="deepseek-chat"
                      value={piModel}
                      onChange={(e) => setPiModel(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={t("settings.piThinkingLevel")}
                  right={
                    <MacSelect
                      style={{ width: 150 }}
                      ariaLabel={t("settings.piThinkingLevel")}
                      value={piThinkingLevel}
                      onValueChange={setPiThinkingLevel}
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
                <SettingRow
                  title={t("settings.skydiveModel")}
                  meta={t("settings.skydiveModelHint")}
                  right={
                    <input
                      type="text"
                      className="wb-input wb-mono !w-[240px]"
                      placeholder="qwen-vl-max"
                      value={skydiveModel}
                      onChange={(e) => setSkydiveModel(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={t("settings.skydiveDialect")}
                  right={
                    <MacSegmentedControl<"deepseek" | "qwen4">
                      value={skydiveDialect}
                      onValueChange={setSkydiveDialect}
                      ariaLabel={t("settings.skydiveDialect")}
                      style={{ minWidth: 168 }}
                      options={[
                        { value: "deepseek", label: t("settings.dialectDeepseek") },
                        { value: "qwen4", label: t("settings.dialectQwen4") },
                      ]}
                    />
                  }
                />
                <SettingRow
                  title={t("settings.skydiveBaseUrl")}
                  right={
                    <input
                      type="url"
                      className="wb-input wb-mono !w-[260px]"
                      placeholder="https://api.example.org/v1"
                      value={skydiveBaseUrl}
                      onChange={(e) => setSkydiveBaseUrl(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={
                    <div className="wb-row-title-line">
                      <span className="wb-row-title">{t("settings.skydiveApiKey")}</span>
                      <span className={`wb-badge ${hasSkydiveApiKey ? "is-green" : "is-neutral"}`}>
                        {hasSkydiveApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                      </span>
                    </div>
                  }
                  right={
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="wb-input wb-mono !w-[220px]"
                      placeholder={hasSkydiveApiKey ? "••••••••" : "sk-..."}
                      value={skydiveApiKeyDraft}
                      onChange={(e) => setSkydiveApiKeyDraft(e.target.value)}
                    />
                  }
                />
              </Section>
            </form>

            <Section id="settings-storage" title={t("settings.sectionStorage")}>
              <SettingRow
                title={t("settings.reportsUsage")}
                meta={`${fmtBytes(quota?.reportsBytes)}${quota?.reportsCount !== undefined ? ` · ${quota.reportsCount} / ${quota.maxRuns ?? 200}` : ""}${maxReportBytes ? ` · max ${fmtBytes(maxReportBytes)}` : ""}`}
                metaClass="wb-tabular"
                right={
                  <button type="button" className="wb-link-btn is-danger" disabled={cleaning !== null} onClick={() => void handleCleanup("reports")}>
                    {cleaning === "reports" ? t("common.deleting") : t("settings.cleanupReports")}
                  </button>
                }
              />
              <SettingRow
                title={t("settings.chatMediaUsage")}
                meta={fmtBytes(quota?.chatMediaBytes)}
                metaClass="wb-tabular"
                right={
                  <button type="button" className="wb-link-btn is-danger" disabled={cleaning !== null} onClick={() => void handleCleanup("chat_media")}>
                    {cleaning === "chat_media" ? t("common.deleting") : t("settings.cleanupMedia")}
                  </button>
                }
              />
              <SettingRow
                title={t("settings.diskFree")}
                meta={quota?.freeDiskBytes !== undefined ? fmtBytes(quota.freeDiskBytes) : "—"}
                metaClass="wb-tabular"
              />
            </Section>

            <Section id="settings-runtime" title={t("settings.sectionCore")}>
              <SettingRow
                title={t("settings.coreStatus")}
                meta={capabilities?.version ? `v${capabilities.version} · ${capabilities.channel ?? "stable"}` : "—"}
                metaClass="wb-mono wb-tabular"
                right={
                  <span className={`inline-flex items-center gap-1.5 wb-badge ${coreOnline ? "is-green" : "is-orange"}`}>
                    <LiveStatusDot color={coreOnline ? "var(--wb-green)" : "var(--wb-orange)"} isActive={coreOnline} />
                    <span>{coreOnline ? t("settings.coreConnected") : t("settings.coreDisconnected")}</span>
                  </span>
                }
              />
              <SettingRow title={t("settings.coreChannel")} meta={capabilities?.channel ?? "stable"} metaClass="wb-mono" />
            </Section>
          </div>
        </div>
      </div>
    </div>
  );
}

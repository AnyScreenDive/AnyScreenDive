import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Languages, Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../i18n/index.ts";
import { buildSetupGuideUrl, buildTrustInstallCommand, detectClientOs } from "../lib/certSetup.ts";
import { coreApi, ApiError } from "../store/apiClient.ts";
import { useWorkbenchStore, type ThemePreference } from "../store/workbenchStore.ts";
import { LiveStatusDot } from "./OrbLogo.tsx";
import { MacSegmentedControl, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

const PROVIDER_PRESETS = {
  "openai-compatible": { baseUrl: "https://api.openai.com/v1", model: "gpt-4.1", visionModel: "gpt-4.1", dialect: "qwen4" },
  anthropic: { baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5", visionModel: "claude-sonnet-4-5", dialect: "qwen4" },
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-chat", visionModel: "deepseek-chat", dialect: "deepseek" },
  ollama: { baseUrl: "http://localhost:11434/v1", model: "qwen3", visionModel: "qwen3-vl", dialect: "qwen4" },
} as const;

const providerPreset = (provider: string) =>
  Object.hasOwn(PROVIDER_PRESETS, provider)
    ? PROVIDER_PRESETS[provider as keyof typeof PROVIDER_PRESETS]
    : PROVIDER_PRESETS["openai-compatible"];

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

export interface SettingsExtraSection {
  readonly id: string;
  readonly label: string;
  readonly content: ReactNode;
}

export interface SettingsViewProps {
  readonly embedded?: boolean;
  readonly sectionsBefore?: ReactNode;
  readonly sectionsAfter?: ReactNode;
  readonly extraSections?: ReadonlyArray<SettingsExtraSection>;
  readonly extraStorageRows?: ReactNode;
  readonly runtimeExtra?: ReactNode;
}

export function SettingsView({
  embedded = false,
  sectionsBefore,
  sectionsAfter,
  extraSections,
  extraStorageRows,
  runtimeExtra,
}: SettingsViewProps = {}) {
  const { t } = useTranslation();
  const {
    capabilities, wsConnected, settings, storage, themePref, language,
    tlsEnabled, tlsTier, caAvailable, passwordConfigured, setupRequired,
    setThemePref, setLanguage, refreshSettingsAndStorage, hydrateInitial, addToast,
  } = useWorkbenchStore();
  const showCertTrustRow = tlsTier === "local-ca" && caAvailable;
  const showSecuritySection = tlsEnabled || passwordConfigured || setupRequired || showCertTrustRow;

  const [provider, setProvider] = useState("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [statefulKvCache, setStatefulKvCache] = useState(false);
  const [piModel, setPiModel] = useState("");
  const [piThinkingLevel, setPiThinkingLevel] = useState("high");
  const [skydiveModel, setSkydiveModel] = useState("");
  const [skydiveBaseUrl, setSkydiveBaseUrl] = useState("");
  const [skydiveApiKeyDraft, setSkydiveApiKeyDraft] = useState("");
  const [dialectOverride, setDialectOverride] = useState<"deepseek" | "qwen4" | null>(null);
  const preset = providerPreset(provider);
  const skydiveDialect = dialectOverride ?? preset.dialect;
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState("settings-appearance");
  const [dirty, setDirty] = useState(false);
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [pwSaving, setPwSaving] = useState(false);
  const [pwStatus, setPwStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    void refreshSettingsAndStorage();
  }, [refreshSettingsAndStorage]);

  useEffect(() => {
    if (!settings?.llm) return;
    const llm = settings.llm;
    const def = llm.default;
    const pi = llm.pi;
    const sk = llm.skydive;
    const configuredProvider = def?.provider ?? llm.provider ?? "openai-compatible";
    setProvider(configuredProvider);
    setBaseUrl(def?.baseUrl ?? llm.baseUrl ?? "");
    setStatefulKvCache((def?.statefulKvCache ?? llm.statefulKvCache) === true);
    setPiModel(pi?.model ?? llm.piModel ?? def?.model ?? "");
    setPiThinkingLevel(pi?.thinkingLevel ?? llm.piThinkingLevel ?? "high");
    setSkydiveModel(sk?.model ?? llm.skydiveModel ?? "");
    setSkydiveBaseUrl(sk?.baseUrl ?? llm.skydiveBaseUrl ?? "");
    const savedDialect = sk?.dialect ?? llm.skydiveDialect;
    setDialectOverride(savedDialect && savedDialect !== providerPreset(configuredProvider).dialect ? savedDialect : null);
    setDirty(false);
  }, [settings]);

  const indexGroups = useMemo(
    () => [
      { id: "settings-appearance", label: t("settings.navAppearance") },
      { id: "settings-llm", label: t("settings.navProviders") },
      { id: "settings-models", label: t("settings.navModels") },
      { id: "settings-storage", label: t("settings.navStorage") },
      ...(showSecuritySection ? [{ id: "settings-security", label: t("settings.navSecurity") }] : []),
      { id: "settings-runtime", label: t("settings.navRuntime") },
      ...(extraSections ?? []).map((sec) => ({ id: sec.id, label: sec.label })),
    ],
    [t, extraSections, showSecuritySection],
  );

  const jumpTo = (id: string) => {
    setActiveGroup(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleSaveLlm = async (e: FormEvent) => {
    e.preventDefault();
    const resolvedModel = piModel.trim() || skydiveModel.trim();
    if (!resolvedModel) {
      addToast("error", t("settings.modelRequired", "Please enter a model name before saving."));
      return;
    }
    setSaving(true);
    try {
      const defPatch: Record<string, unknown> = {
        provider,
        baseUrl: baseUrl.trim(),
        model: resolvedModel,
        statefulKvCache,
      };
      if (apiKeyDraft.trim()) defPatch.apiKey = apiKeyDraft.trim();

      const piPatch: Record<string, unknown> = {
        ...defPatch,
        model: piModel.trim() || resolvedModel,
        thinkingLevel: piThinkingLevel,
      };
      const skydivePatch: Record<string, unknown> = {
        provider,
        baseUrl: skydiveBaseUrl.trim() || baseUrl.trim(),
        model: skydiveModel.trim() || resolvedModel,
        statefulKvCache,
        dialect: skydiveDialect,
      };
      if (skydiveApiKeyDraft.trim()) skydivePatch.apiKey = skydiveApiKeyDraft.trim();

      await coreApi.patchSettings({ llm: { default: defPatch, pi: piPatch, skydive: skydivePatch } });
      setApiKeyDraft("");
      setSkydiveApiKeyDraft("");
      setDirty(false);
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
  const keyOptional = provider === "ollama";
  const maxReportBytes = quota?.maxBytes ?? quota?.maxReportsBytes;
  const coreOnline = wsConnected && Boolean(capabilities);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {!embedded && (
        <header className="wb-page-header">
          <div className="flex flex-col min-w-0">
            <h1 className="wb-page-title">{t("settings.title")}</h1>
            <span className="wb-page-subtitle">{t("settings.subtitle")}</span>
          </div>
        </header>
      )}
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
            {sectionsBefore}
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

            <form onSubmit={(e) => void handleSaveLlm(e)} onChangeCapture={() => setDirty(true)} className="flex flex-col gap-6">
              <Section id="settings-llm" title={t("settings.sectionLlm")}>
                <SettingRow
                  title={t("settings.llmProvider")}
                  right={
                    <MacSelect
                      style={{ width: 200 }}
                      ariaLabel={t("settings.llmProvider")}
                      value={provider}
                      onValueChange={(v) => { setProvider(v); setDirty(true); }}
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
                      placeholder={preset.baseUrl}
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={
                    <div className="wb-row-title-line">
                      <span className="wb-row-title">{t("settings.llmApiKey")}</span>
                      <span className={`wb-badge ${keyOptional || hasDefaultApiKey ? "is-green" : "is-neutral"}`}>
                        {keyOptional ? t("settings.llmApiKeyOptionalOllama") : hasDefaultApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                      </span>
                    </div>
                  }
                  meta={t("settings.llmApiKeyHint")}
                  right={
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="wb-input wb-mono !w-[220px]"
                      placeholder={hasDefaultApiKey ? "••••••••" : keyOptional ? "" : "sk-..."}
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                    />
                  }
                />
              </Section>

              <Section id="settings-models" title={t("settings.sectionModels")}>
                <SettingRow
                  title={t("settings.piModel")}
                  meta={t("settings.piModelHint")}
                  right={
                    <input
                      type="text"
                      className="wb-input wb-mono !w-[240px]"
                      placeholder={preset.model}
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
                      onValueChange={(v) => { setPiThinkingLevel(v); setDirty(true); }}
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
                      placeholder={preset.visionModel}
                      value={skydiveModel}
                      onChange={(e) => setSkydiveModel(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={t("settings.skydiveBaseUrl")}
                  right={
                    <input
                      type="url"
                      className="wb-input wb-mono !w-[260px]"
                      placeholder={baseUrl || preset.baseUrl}
                      value={skydiveBaseUrl}
                      onChange={(e) => setSkydiveBaseUrl(e.target.value)}
                    />
                  }
                />
                <SettingRow
                  title={
                    <div className="wb-row-title-line">
                      <span className="wb-row-title">{t("settings.skydiveApiKey")}</span>
                      <span className={`wb-badge ${keyOptional || hasSkydiveApiKey ? "is-green" : "is-neutral"}`}>
                        {keyOptional ? t("settings.llmApiKeyOptionalOllama") : hasSkydiveApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                      </span>
                    </div>
                  }
                  right={
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="wb-input wb-mono !w-[220px]"
                      placeholder={hasSkydiveApiKey ? "••••••••" : keyOptional ? "" : "sk-..."}
                      value={skydiveApiKeyDraft}
                      onChange={(e) => setSkydiveApiKeyDraft(e.target.value)}
                    />
                  }
                />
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
                            onCheckedChange={(v) => { setStatefulKvCache(v); setDirty(true); }}
                            ariaLabel={t("settings.statefulKvCache")}
                          />
                        }
                      />
                      <SettingRow
                        title={t("settings.skydiveDialect")}
                        right={
                          <MacSegmentedControl<"deepseek" | "qwen4">
                            value={skydiveDialect}
                            onValueChange={(v) => { setDialectOverride(v); setDirty(true); }}
                            ariaLabel={t("settings.skydiveDialect")}
                            style={{ minWidth: 168 }}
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
              </Section>

              <div
                className="sticky bottom-3 z-20 flex items-center justify-between gap-3 px-4 py-2.5 rounded-[12px] border-[0.5px] border-wb-sep"
                style={{
                  background: "var(--wb-popover-bg)",
                  boxShadow: "var(--wb-shadow-popover)",
                }}
              >
                <span className="text-[12px] text-wb-muted">
                  {dirty ? t("settings.unsavedChanges", "Unsaved changes") : t("settings.saved")}
                </span>
                <button type="submit" className="wb-pill-btn is-compact is-primary" disabled={saving || !dirty}>
                  {saving ? t("common.saving") : t("settings.saveLlm")}
                </button>
              </div>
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
              {extraStorageRows}
            </Section>

            {showSecuritySection && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (pwSaving) return;
                  if (newPw.length < 6) {
                    setPwStatus({ kind: "err", text: t("auth.passcodeTooShort", { min: 6 }) });
                    return;
                  }
                  if (newPw !== confirmPw) {
                    setPwStatus({ kind: "err", text: t("auth.passcodeMismatch") });
                    return;
                  }
                  setPwSaving(true);
                  setPwStatus(null);
                  const op = passwordConfigured
                    ? coreApi.changePassword(currentPw, newPw, confirmPw)
                    : coreApi.setupPassword(newPw, confirmPw);
                  void op
                    .then(async () => {
                      setCurrentPw("");
                      setNewPw("");
                      setConfirmPw("");
                      const msg = passwordConfigured ? t("auth.changePasscodeSuccess") : t("auth.setupPasscodeSuccess");
                      setPwStatus({ kind: "ok", text: msg });
                      addToast("success", msg);
                      await hydrateInitial();
                    })
                    .catch((err) => {
                      const msg =
                        err instanceof ApiError && err.status === 401
                          ? t("auth.wrongCurrentPasscode")
                          : err instanceof ApiError && err.status === 429
                            ? t("auth.rateLimited", { seconds: err.retryAfterSec ?? 60 })
                            : err instanceof Error
                              ? err.message
                              : t("errors.NETWORK_ERROR");
                      setPwStatus({ kind: "err", text: msg });
                    })
                    .finally(() => setPwSaving(false));
                }}
              >
                <Section
                  id="settings-security"
                  title={passwordConfigured ? t("auth.changePasscodeTitle") : t("auth.setupTitle")}
                >
                  {passwordConfigured && (
                    <SettingRow
                      title={t("auth.currentPasscodeLabel")}
                      right={
                        <input
                          id="asd-pw-current"
                          type="password"
                          autoComplete="current-password"
                          className="wb-input wb-mono !h-[32px] w-[220px]"
                          placeholder={t("auth.currentPasscodePlaceholder")}
                          value={currentPw}
                          onChange={(e) => { setCurrentPw(e.target.value); setPwStatus(null); }}
                        />
                      }
                    />
                  )}
                  <SettingRow
                    title={t("auth.newPasscodeLabel")}
                    right={
                      <input
                        id="asd-pw-new"
                        type="password"
                        autoComplete="new-password"
                        className="wb-input wb-mono !h-[32px] w-[220px]"
                        placeholder={t("auth.newPasscodePlaceholder")}
                        value={newPw}
                        onChange={(e) => { setNewPw(e.target.value); setPwStatus(null); }}
                      />
                    }
                  />
                  <SettingRow
                    title={t("auth.confirmPasscodeLabel")}
                    right={
                      <input
                        id="asd-pw-confirm"
                        type="password"
                        autoComplete="new-password"
                        className="wb-input wb-mono !h-[32px] w-[220px]"
                        placeholder={t("auth.confirmPasscodePlaceholder")}
                        value={confirmPw}
                        onChange={(e) => { setConfirmPw(e.target.value); setPwStatus(null); }}
                      />
                    }
                  />
                  <div className="wb-row flex-wrap gap-2">
                    <div className="wb-row-main">
                      {pwStatus ? (
                        <div className={`text-[12px] ${pwStatus.kind === "ok" ? "text-wb-green" : "text-wb-red"}`}>
                          {pwStatus.text}
                        </div>
                      ) : (
                        <div className="wb-row-meta">{t("auth.forgotHint")}</div>
                      )}
                    </div>
                    <button
                      type="submit"
                      className="wb-pill-btn is-compact is-primary"
                      disabled={pwSaving || newPw.length < 6 || !confirmPw || (passwordConfigured && !currentPw)}
                    >
                      {pwSaving
                        ? t("common.saving")
                        : passwordConfigured
                          ? t("auth.changePasscodeSubmit")
                          : t("auth.setupSubmit")}
                    </button>
                  </div>
                  {showCertTrustRow && (
                    <SettingRow
                      title={t("auth.trustCertTitle")}
                      meta={t("auth.trustCertHint")}
                      right={
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            className="wb-pill-btn is-compact"
                            onClick={() => {
                              const cmd = buildTrustInstallCommand(window.location, detectClientOs());
                              const done = () => addToast("success", t("auth.trustCommandCopiedToast"));
                              const fallbackCopy = () => {
                                const ta = document.createElement("textarea");
                                ta.value = cmd;
                                ta.style.position = "fixed";
                                ta.style.opacity = "0";
                                document.body.appendChild(ta);
                                ta.select();
                                document.execCommand("copy");
                                ta.remove();
                                done();
                              };
                              if (navigator.clipboard?.writeText) {
                                void navigator.clipboard.writeText(cmd).then(done, fallbackCopy);
                              } else {
                                fallbackCopy();
                              }
                            }}
                          >
                            {t("auth.copyTrustCommand")}
                          </button>
                          <a
                            href={buildSetupGuideUrl(window.location)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="wb-link-btn shrink-0"
                          >
                            {t("auth.openSetupGuideLink")}
                          </a>
                        </div>
                      }
                    />
                  )}
                </Section>
              </form>
            )}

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
              {runtimeExtra}
            </Section>
            {extraSections?.map((sec) => (
              <div key={sec.id} id={sec.id} className="scroll-mt-4">
                {sec.content}
              </div>
            ))}
            {sectionsAfter}
          </div>
        </div>
      </div>
    </div>
  );
}

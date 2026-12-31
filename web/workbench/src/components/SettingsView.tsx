import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Languages, Loader2, Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SupportedLocale } from "../i18n/index.ts";
import { buildSetupGuideUrl, buildTrustInstallCommand, detectClientOs } from "../lib/certSetup.ts";
import {
  formatProbeError,
  inferSkydiveDialect,
  isAdaptedSkydiveModel,
  mapPiProviderForSkydive,
  PI_PROVIDER_OPTIONS,
  PI_RECOMMENDED_PRESETS,
  SKYDIVE_PROVIDER_OPTIONS,
  SKYDIVE_RECOMMENDED_PRESETS,
  type PiProviderKind,
  type SkydiveDialectKind,
  type SkydiveProviderKind,
} from "../lib/llmCatalog.ts";
import { coreApi, ApiError } from "../store/apiClient.ts";
import type { LlmTestTargetDTO } from "../store/types.ts";
import { useWorkbenchStore, type ThemePreference } from "../store/workbenchStore.ts";
import { LiveStatusDot } from "./OrbLogo.tsx";
import { MacSegmentedControl, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

const fmtBytes = (b?: number) =>
  !b || !Number.isFinite(b) || b <= 0 ? "0 MB" : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;

function Section({ id, title, extra, highlighted = false, children }: { readonly id: string; readonly title: string; readonly extra?: ReactNode; readonly highlighted?: boolean; readonly children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-4">
      <div className="wb-section-head">
        <h2 className="wb-section-title">{title}</h2>
        {extra && <div className="ml-auto flex items-center gap-1.5">{extra}</div>}
      </div>
      <div className={`wb-card${highlighted ? " is-highlighted" : ""}`}>{children}</div>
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
    settingsFocusRequest, clearSettingsFocusRequest,
    setThemePref, setLanguage, refreshSettingsAndStorage, refreshLlmHealth, hydrateInitial, addToast,
  } = useWorkbenchStore();
  const isZh = language === "zh-CN";
  const showCertTrustRow = tlsTier === "local-ca" && caAvailable;
  const showSecuritySection = tlsEnabled || passwordConfigured || setupRequired || showCertTrustRow;

  const [provider, setProvider] = useState<PiProviderKind>("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [statefulKvCache, setStatefulKvCache] = useState(false);
  const [piModel, setPiModel] = useState("");
  const [piThinkingLevel, setPiThinkingLevel] = useState("high");
  const [shareSkydive, setShareSkydive] = useState(true);
  const [skydiveProvider, setSkydiveProvider] = useState<SkydiveProviderKind>("deepseek");
  const [skydiveModel, setSkydiveModel] = useState("");
  const [skydiveBaseUrl, setSkydiveBaseUrl] = useState("");
  const [skydiveApiKeyDraft, setSkydiveApiKeyDraft] = useState("");
  const [dialectOverride, setDialectOverride] = useState<SkydiveDialectKind | null>(null);
  const [testingPi, setTestingPi] = useState(false);
  const [testingSky, setTestingSky] = useState(false);
  const [piTestResult, setPiTestResult] = useState<LlmTestTargetDTO | null>(null);
  const [skyTestResult, setSkyTestResult] = useState<LlmTestTargetDTO | null>(null);
  const [confirmNonAdapted, setConfirmNonAdapted] = useState(false);
  const [highlightedSection, setHighlightedSection] = useState<string | null>(null);

  const effectiveSkyProvider: SkydiveProviderKind = shareSkydive
    ? mapPiProviderForSkydive(provider)
    : skydiveProvider;
  const effectiveSkyBaseUrl = shareSkydive ? baseUrl : skydiveBaseUrl;
  const skydiveDialect = dialectOverride ?? inferSkydiveDialect(skydiveModel);
  const skydiveAdapted = isAdaptedSkydiveModel(skydiveModel);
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
    if (!settingsFocusRequest) return;
    const { sectionId } = settingsFocusRequest;
    setActiveGroup(sectionId);
    setHighlightedSection(sectionId);
    const raf = requestAnimationFrame(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    const timer = window.setTimeout(() => setHighlightedSection((cur) => (cur === sectionId ? null : cur)), 1500);
    clearSettingsFocusRequest();
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [settingsFocusRequest, clearSettingsFocusRequest]);

  useEffect(() => {
    if (!settings?.llm) return;
    const llm = settings.llm;
    const def = llm.default;
    const pi = llm.pi;
    const sk = llm.skydive;
    const configuredProvider = (pi?.provider ?? def?.provider ?? llm.provider ?? "openai-compatible") as PiProviderKind;
    const resolvedBase = pi?.baseUrl ?? def?.baseUrl ?? llm.baseUrl ?? "";
    const resolvedSkyBase = sk?.baseUrl ?? llm.skydiveBaseUrl ?? "";
    const resolvedSkyProv = (sk?.provider ?? mapPiProviderForSkydive(configuredProvider)) as SkydiveProviderKind;
    setProvider(configuredProvider);
    setBaseUrl(resolvedBase);
    setStatefulKvCache((def?.statefulKvCache ?? llm.statefulKvCache) === true);
    setPiModel(pi?.model ?? llm.piModel ?? def?.model ?? "");
    setPiThinkingLevel(pi?.thinkingLevel ?? llm.piThinkingLevel ?? "high");
    setSkydiveModel(sk?.model ?? llm.skydiveModel ?? def?.model ?? "");
    setSkydiveProvider(resolvedSkyProv);
    setSkydiveBaseUrl(resolvedSkyBase);
    const sameEndpoint =
      (!resolvedSkyBase || resolvedSkyBase.replace(/\/+$/, "") === resolvedBase.replace(/\/+$/, "")) &&
      !sk?.hasApiKey;
    setShareSkydive(sameEndpoint);
    const savedDialect = sk?.dialect ?? llm.skydiveDialect;
    setDialectOverride(savedDialect === "deepseek" || savedDialect === "qwen4" ? savedDialect : null);
    setConfirmNonAdapted(false);
    setDirty(false);
  }, [settings]);

  const indexGroups = useMemo(
    () => [
      { id: "settings-appearance", label: t("settings.navAppearance") },
      { id: "settings-llm", label: t("settings.navLlmPi") },
      { id: "settings-models", label: t("settings.navLlmSkydive") },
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

  const handleTestTarget = async (target: "pi" | "skydive") => {
    if (target === "pi") {
      setTestingPi(true);
      setPiTestResult(null);
      try {
        const res = await coreApi.testLlm({
          target: "pi",
          pi: {
            provider,
            baseUrl: baseUrl.trim(),
            model: piModel.trim(),
            ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
          },
        });
        if (res.pi) setPiTestResult(res.pi);
      } catch (err) {
        setPiTestResult({
          ok: false,
          latencyMs: 0,
          errorCode: "UNREACHABLE",
          detail: err instanceof Error ? err.message : "Probe failed",
        });
      } finally {
        setTestingPi(false);
      }
      return;
    }
    setTestingSky(true);
    setSkyTestResult(null);
    try {
      const keyForSky = (shareSkydive ? apiKeyDraft : skydiveApiKeyDraft).trim();
      const res = await coreApi.testLlm({
        target: "skydive",
        skydive: {
          provider: effectiveSkyProvider,
          baseUrl: effectiveSkyBaseUrl.trim(),
          model: skydiveModel.trim(),
          ...(keyForSky ? { apiKey: keyForSky } : {}),
        },
      });
      if (res.skydive) setSkyTestResult(res.skydive);
    } catch (err) {
      setSkyTestResult({
        ok: false,
        latencyMs: 0,
        errorCode: "UNREACHABLE",
        detail: err instanceof Error ? err.message : "Probe failed",
      });
    } finally {
      setTestingSky(false);
    }
  };

  const persistLlmSettings = async () => {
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
        provider: effectiveSkyProvider,
        baseUrl: effectiveSkyBaseUrl.trim() || baseUrl.trim(),
        model: skydiveModel.trim() || resolvedModel,
        statefulKvCache,
        dialect: skydiveDialect,
      };
      const skyKey = shareSkydive ? apiKeyDraft.trim() : skydiveApiKeyDraft.trim();
      if (skyKey) skydivePatch.apiKey = skyKey;

      await coreApi.patchSettings({ llm: { default: defPatch, pi: piPatch, skydive: skydivePatch } });
      setApiKeyDraft("");
      setSkydiveApiKeyDraft("");
      setDirty(false);
      setConfirmNonAdapted(false);
      await refreshSettingsAndStorage();
      await refreshLlmHealth();
      addToast("success", t("settings.saved"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveLlm = async (e: FormEvent) => {
    e.preventDefault();
    if (skydiveModel.trim() && !skydiveAdapted && !confirmNonAdapted) {
      setConfirmNonAdapted(true);
      return;
    }
    await persistLlmSettings();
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
              <Section
                id="settings-llm"
                title={t("llm.piCardTitle")}
                highlighted={highlightedSection === "settings-llm"}
                extra={
                  <button
                    type="button"
                    data-testid="settings-test-pi"
                    className="wb-pill-btn is-compact"
                    disabled={testingPi}
                    onClick={() => void handleTestTarget("pi")}
                  >
                    {testingPi && <Loader2 size={12} className="wb-spin" />}
                    <span>{testingPi ? t("llm.testing") : t("llm.testOnly")}</span>
                  </button>
                }
              >
                <div className="px-4 py-2.5 flex flex-wrap gap-1.5 border-b-[0.5px] border-wb-sep bg-wb-subtle/30">
                  {PI_RECOMMENDED_PRESETS.map((p) => {
                    const active = provider === p.provider && piModel.trim() === p.model;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`wb-preset-chip${active ? " is-active" : ""}${p.recommended ? " is-recommended" : ""}`}
                        onClick={() => {
                          setProvider(p.provider);
                          setBaseUrl(p.baseUrl);
                          setPiModel(p.model);
                          setPiTestResult(null);
                          setDirty(true);
                        }}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <SettingRow
                  title={t("llm.protocolLabel")}
                  right={
                    <MacSelect
                      style={{ width: 200 }}
                      ariaLabel={t("llm.protocolLabel")}
                      value={provider}
                      onValueChange={(v) => {
                        const next = v as PiProviderKind;
                        const opt = PI_PROVIDER_OPTIONS.find((o) => o.value === next);
                        setProvider(next);
                        if (opt && !baseUrl.trim()) setBaseUrl(opt.defaultBaseUrl);
                        setPiTestResult(null);
                        setDirty(true);
                      }}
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
                      className="wb-input wb-mono !w-[280px]"
                      placeholder={PI_PROVIDER_OPTIONS.find((o) => o.value === provider)?.defaultBaseUrl ?? "https://api.openai.com/v1"}
                      value={baseUrl}
                      onChange={(e) => { setBaseUrl(e.target.value); setPiTestResult(null); }}
                    />
                  }
                />
                <SettingRow
                  title={t("settings.piModel")}
                  meta={t("settings.piModelHint")}
                  right={
                    <input
                      type="text"
                      className="wb-input wb-mono !w-[240px]"
                      placeholder={PI_PROVIDER_OPTIONS.find((o) => o.value === provider)?.defaultModel ?? ""}
                      value={piModel}
                      onChange={(e) => { setPiModel(e.target.value); setPiTestResult(null); }}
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
                      onChange={(e) => { setApiKeyDraft(e.target.value); setPiTestResult(null); }}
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
              </Section>

              <Section
                id="settings-models"
                title={t("llm.skydiveCardTitle")}
                highlighted={highlightedSection === "settings-models"}
                extra={
                  <button
                    type="button"
                    data-testid="settings-test-skydive"
                    className="wb-pill-btn is-compact"
                    disabled={testingSky}
                    onClick={() => void handleTestTarget("skydive")}
                  >
                    {testingSky && <Loader2 size={12} className="wb-spin" />}
                    <span>{testingSky ? t("llm.testing") : t("llm.testOnly")}</span>
                  </button>
                }
              >
                <div className="px-4 py-2.5 flex flex-wrap gap-1.5 border-b-[0.5px] border-wb-sep bg-wb-subtle/30">
                  {SKYDIVE_RECOMMENDED_PRESETS.map((p) => {
                    const active = skydiveModel.trim() === p.model;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        title={isZh ? p.noteZh : p.noteEn}
                        className={`wb-preset-chip${active ? " is-active" : ""}${p.recommended ? " is-recommended" : ""}`}
                        onClick={() => {
                          setSkydiveModel(p.model);
                          setDialectOverride(p.dialect);
                          if (!shareSkydive) {
                            setSkydiveProvider(p.provider);
                            setSkydiveBaseUrl(p.baseUrl);
                          } else if (p.provider === "ollama") {
                            setShareSkydive(false);
                            setSkydiveProvider("ollama");
                            setSkydiveBaseUrl(p.baseUrl);
                          }
                          setSkyTestResult(null);
                          setConfirmNonAdapted(false);
                          setDirty(true);
                        }}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <SettingRow
                  title={t("llm.shareEndpointLabel")}
                  meta={shareSkydive ? (effectiveSkyBaseUrl || t("settings.llmBaseUrlHint")) : undefined}
                  right={
                    <MacSwitch
                      checked={shareSkydive}
                      onCheckedChange={(checked) => {
                        setShareSkydive(checked);
                        setSkyTestResult(null);
                        setDirty(true);
                      }}
                      ariaLabel={t("llm.shareEndpointLabel")}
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
                      placeholder="deepseek-flash"
                      value={skydiveModel}
                      onChange={(e) => {
                        setSkydiveModel(e.target.value);
                        setDialectOverride(null);
                        setSkyTestResult(null);
                        setConfirmNonAdapted(false);
                      }}
                    />
                  }
                />
                {!shareSkydive && (
                  <>
                    <SettingRow
                      title={t("llm.protocolLabel")}
                      right={
                        <MacSelect
                          style={{ width: 200 }}
                          ariaLabel={t("llm.protocolLabel")}
                          value={skydiveProvider}
                          onValueChange={(v) => {
                            const next = v as SkydiveProviderKind;
                            const opt = SKYDIVE_PROVIDER_OPTIONS.find((o) => o.value === next);
                            setSkydiveProvider(next);
                            if (opt?.defaultBaseUrl && !skydiveBaseUrl.trim()) setSkydiveBaseUrl(opt.defaultBaseUrl);
                            setSkyTestResult(null);
                            setDirty(true);
                          }}
                          options={SKYDIVE_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                        />
                      }
                    />
                    <SettingRow
                      title={t("settings.skydiveBaseUrl")}
                      right={
                        <input
                          type="url"
                          className="wb-input wb-mono !w-[260px]"
                          placeholder={baseUrl || "https://api.deepseek.com/v1"}
                          value={skydiveBaseUrl}
                          onChange={(e) => { setSkydiveBaseUrl(e.target.value); setSkyTestResult(null); }}
                        />
                      }
                    />
                    <SettingRow
                      title={
                        <div className="wb-row-title-line">
                          <span className="wb-row-title">{t("settings.skydiveApiKey")}</span>
                          <span className={`wb-badge ${effectiveSkyProvider === "ollama" || hasSkydiveApiKey ? "is-green" : "is-neutral"}`}>
                            {effectiveSkyProvider === "ollama" ? t("settings.llmApiKeyOptionalOllama") : hasSkydiveApiKey ? t("settings.llmApiKeySet") : t("settings.llmApiKeyUnset")}
                          </span>
                        </div>
                      }
                      right={
                        <input
                          type="password"
                          autoComplete="new-password"
                          className="wb-input wb-mono !w-[220px]"
                          placeholder={hasSkydiveApiKey ? "••••••••" : effectiveSkyProvider === "ollama" ? "" : "sk-..."}
                          value={skydiveApiKeyDraft}
                          onChange={(e) => { setSkydiveApiKeyDraft(e.target.value); setSkyTestResult(null); }}
                        />
                      }
                    />
                  </>
                )}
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
                            onCheckedChange={(v) => { setStatefulKvCache(v); setDirty(true); }}
                            ariaLabel={t("settings.statefulKvCache")}
                          />
                        }
                      />
                      <SettingRow
                        title={t("settings.skydiveDialect")}
                        right={
                          <MacSegmentedControl<SkydiveDialectKind>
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

              {confirmNonAdapted && (
                <div className="wb-llm-amber-note !items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-wb-text">{t("llm.nonAdaptedConfirmTitle")}</div>
                    <div className="text-wb-muted mt-0.5">{t("llm.nonAdaptedConfirmBody")}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button type="button" className="wb-pill-btn is-compact" onClick={() => setConfirmNonAdapted(false)}>
                      {t("llm.backToEdit")}
                    </button>
                    <button type="button" className="wb-pill-btn is-compact is-primary" disabled={saving} onClick={() => void persistLlmSettings()}>
                      {saving ? t("common.saving") : t("llm.confirmContinue")}
                    </button>
                  </div>
                </div>
              )}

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

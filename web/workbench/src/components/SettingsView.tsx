import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Languages, Loader2, Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import type { WorkbenchContext } from "../extensions/types.ts";
import type { SupportedLocale } from "../i18n/index.ts";
import {
  formatProbeError,
  inferSkydiveDialect,
  isAdaptedSkydiveModel,
  mapPiProviderForSkydive,
  PI_PROVIDER_OPTIONS,
  SKYDIVE_PROVIDER_OPTIONS,
  sortSkydiveModels,
  type PiProviderKind,
  type SkydiveDialectKind,
  type SkydiveProviderKind,
} from "../lib/llmCatalog.ts";
import { coreApi } from "../store/apiClient.ts";
import type { LlmTestTargetDTO } from "../store/types.ts";
import { useWorkbenchStore, type ThemePreference } from "../store/workbenchStore.ts";
import { ModelComboboxField } from "./ModelComboboxField.tsx";
import { LiveStatusDot } from "./OrbLogo.tsx";
import { SettingsSecuritySection } from "./SettingsSecuritySection.tsx";
import { MacSegmentedControl, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

const EMPTY_SETTINGS_SECTIONS = [] as const;

function isBlankOrKnownDefaultBaseUrl(
  current: string,
  options: ReadonlyArray<{ defaultBaseUrl?: string }>,
): boolean {
  const normalized = current.trim().replace(/\/+$/, "");
  if (!normalized) return true;
  return options.some(
    (opt) => (opt.defaultBaseUrl ?? "").trim().replace(/\/+$/, "") === normalized,
  );
}

const scrollBehavior = (): ScrollBehavior =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

const fmtBytes = (b?: number) =>
  !b || !Number.isFinite(b) || b <= 0 ? "0 MB" : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;

function Section({ id, title, extra, highlighted = false, allowOverflow = false, children }: { readonly id: string; readonly title: string; readonly extra?: ReactNode; readonly highlighted?: boolean; readonly allowOverflow?: boolean; readonly children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-4">
      <div className="wb-section-head">
        <h2 className="wb-section-title">{title}</h2>
        {extra && <div className="ml-auto flex items-center gap-1.5">{extra}</div>}
      </div>
      <div className={`wb-card${highlighted ? " is-highlighted" : ""}${allowOverflow ? " !overflow-visible" : ""}`}>{children}</div>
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
  const extension = useWorkbenchExtension();
  const {
    route, capabilities, plugins, devices, skills, wsConnected, settings, storage, themePref, language, resolvedTheme,
    tlsEnabled, tlsTier, caAvailable, passwordConfigured, setupRequired,
    settingsFocusRequest, clearSettingsFocusRequest,
    navigate, openAddDeviceModal, refreshDevicesAndPlugins, refreshSkills,
    setThemePref, setLanguage, refreshSettingsAndStorage, refreshLlmHealth, addToast,
  } = useWorkbenchStore();
  const showCertTrustRow = tlsTier === "local-ca" && caAvailable;
  const showSecuritySection = tlsEnabled || passwordConfigured || setupRequired || showCertTrustRow;

  const [provider, setProvider] = useState<PiProviderKind>("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [statefulKvCache, setStatefulKvCache] = useState(false);
  const [piModel, setPiModel] = useState("");
  const [piThinkingLevel, setPiThinkingLevel] = useState("high");
  const [piModels, setPiModels] = useState<string[]>([]);
  const [piFetching, setPiFetching] = useState(false);
  const [piFetchFailed, setPiFetchFailed] = useState(false);

  const [shareSkydive, setShareSkydive] = useState(true);
  const [skydiveProvider, setSkydiveProvider] = useState<SkydiveProviderKind>("deepseek");
  const [skydiveModel, setSkydiveModel] = useState("");
  const [skydiveBaseUrl, setSkydiveBaseUrl] = useState("");
  const [skydiveApiKeyDraft, setSkydiveApiKeyDraft] = useState("");
  const [skyModels, setSkyModels] = useState<string[]>([]);
  const [skyFetching, setSkyFetching] = useState(false);
  const [skyFetchFailed, setSkyFetchFailed] = useState(false);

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
  const piChoiceItems = useMemo(() => piModels.map((id) => ({ id })), [piModels]);
  const skyChoiceItems = useMemo(
    () => sortSkydiveModels(shareSkydive ? piModels : skyModels),
    [shareSkydive, piModels, skyModels],
  );
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState("settings-appearance");
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ignoreSpyUntilRef = useRef(0);

  useEffect(() => {
    void refreshSettingsAndStorage();
  }, [refreshSettingsAndStorage]);

  useEffect(() => {
    if (!settingsFocusRequest) return;
    const { sectionId } = settingsFocusRequest;
    setActiveGroup(sectionId);
    setHighlightedSection(sectionId);
    ignoreSpyUntilRef.current = Date.now() + 700;
    const raf = requestAnimationFrame(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    });
    const timer = window.setTimeout(() => setHighlightedSection((cur) => (cur === sectionId ? null : cur)), 1500);
    clearSettingsFocusRequest();
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [settingsFocusRequest, clearSettingsFocusRequest]);

  useEffect(() => {
    if (!settings?.llm || dirtyRef.current) return;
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
    setPiModels(pi?.availableModels ? [...pi.availableModels] : []);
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

  const extSections = extension?.settingsSections ?? EMPTY_SETTINGS_SECTIONS;
  const extBefore = useMemo(() => extSections.filter((s) => s.placement === "before"), [extSections]);
  const extAfter = useMemo(() => extSections.filter((s) => s.placement !== "before"), [extSections]);
  const wbCtx: WorkbenchContext = {
    route, capabilities, plugins, devices, skills, settings, language, resolvedTheme,
    navigate, refreshDevices: refreshDevicesAndPlugins, refreshSkills,
    refreshSettings: refreshSettingsAndStorage, openAddDeviceModal, addToast,
  };

  const indexGroups = useMemo(
    () => [
      ...extBefore.map((sec) => ({ id: sec.id, label: sec.label })),
      { id: "settings-appearance", label: t("settings.navAppearance") },
      { id: "settings-llm", label: t("settings.navLlmPi") },
      { id: "settings-models", label: t("settings.navLlmSkydive") },
      { id: "settings-storage", label: t("settings.navStorage") },
      ...(showSecuritySection ? [{ id: "settings-security", label: t("settings.navSecurity") }] : []),
      { id: "settings-runtime", label: t("settings.navRuntime") },
      ...(extraSections ?? []).map((sec) => ({ id: sec.id, label: sec.label })),
      ...extAfter.map((sec) => ({ id: sec.id, label: sec.label })),
    ],
    [t, extraSections, showSecuritySection, extBefore, extAfter],
  );

  const jumpTo = (id: string) => {
    setActiveGroup(id);
    ignoreSpyUntilRef.current = Date.now() + 700;
    document.getElementById(id)?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  };

  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root || indexGroups.length === 0) return;
    const ids = indexGroups.map((g) => g.id);
    const els = ids.map((id) => document.getElementById(id)).filter((el): el is HTMLElement => Boolean(el));
    if (els.length === 0) return;
    const visibleIds = new Set<string>();
    const pickActive = () => {
      if (Date.now() < ignoreSpyUntilRef.current) return;
      if (root.scrollHeight - root.scrollTop - root.clientHeight <= 24) {
        setActiveGroup(ids[ids.length - 1]!);
        return;
      }
      const firstVisible = ids.find((id) => visibleIds.has(id));
      if (firstVisible) setActiveGroup(firstVisible);
    };
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                if (entry.isIntersecting) visibleIds.add(entry.target.id);
                else visibleIds.delete(entry.target.id);
              }
              pickActive();
            },
            { root, rootMargin: "-10% 0px -60% 0px", threshold: [0, 0.2] },
          )
        : null;
    for (const el of els) observer?.observe(el);
    root.addEventListener("scroll", pickActive, { passive: true });
    return () => {
      observer?.disconnect();
      root.removeEventListener("scroll", pickActive);
    };
  }, [indexGroups]);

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

  const fetchModelsFor = async (target: "pi" | "skydive") => {
    const prov = target === "pi" ? provider : skydiveProvider;
    const url = (target === "pi" ? baseUrl : skydiveBaseUrl).trim();
    const key = (target === "pi" ? apiKeyDraft : skydiveApiKeyDraft).trim();
    if (!url) return;
    if (target === "pi") {
      setPiFetching(true);
      setPiFetchFailed(false);
      try {
        const res = await coreApi.listLlmModels({ target: "pi", provider: prov, baseUrl: url, ...(key ? { apiKey: key } : {}) });
        setPiModels(res.ok ? res.models : []);
        setPiFetchFailed(!res.ok || res.models.length === 0);
      } catch {
        setPiModels([]);
        setPiFetchFailed(true);
      } finally {
        setPiFetching(false);
      }
      return;
    }
    setSkyFetching(true);
    setSkyFetchFailed(false);
    try {
      const res = await coreApi.listLlmModels({ target: "skydive", provider: prov, baseUrl: url, ...(key ? { apiKey: key } : {}) });
      setSkyModels(res.ok ? res.models : []);
      setSkyFetchFailed(!res.ok || res.models.length === 0);
    } catch {
      setSkyModels([]);
      setSkyFetchFailed(true);
    } finally {
      setSkyFetching(false);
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
      const mergedAvailable = [...new Set([piModel.trim() || resolvedModel, ...piModels].filter(Boolean))].slice(0, 200);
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
        ...(mergedAvailable.length > 0 ? { availableModels: mergedAvailable } : {}),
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
      dirtyRef.current = false;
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
  const coreVersion = capabilities?.coreVersion ?? capabilities?.version;
  const coreOnline = wsConnected && Boolean(capabilities);
  const reportMaxRuns = quota?.maxRuns ?? 200;
  const reportRatio =
    quota?.reportsCount !== undefined && reportMaxRuns > 0
      ? Math.min(1, Math.max(0, quota.reportsCount / reportMaxRuns))
      : null;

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
      <div ref={scrollContainerRef} className="wb-scroll-page wb-scroll-hidden">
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
            {extBefore.map((sec) => (
              <div key={sec.id} id={sec.id} className="scroll-mt-4">
                {sec.render(wbCtx)}
              </div>
            ))}
            <Section id="settings-appearance" title={t("settings.sectionAppearance")}>
              <SettingRow
                title={t("settings.themeLabel")}
                meta={t("settings.themeHint")}
                right={
                  <MacSegmentedControl<ThemePreference>
                    value={themePref}
                    onValueChange={setThemePref}
                    ariaLabel={t("settings.themeLabel")}
                    className="w-[220px]"
                    style={{ width: 220 }}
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
                    className="w-[220px]"
                    style={{ width: 220 }}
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
                allowOverflow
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
                <SettingRow
                  title={t("llm.protocolLabel")}
                  right={
                    <MacSelect
                      style={{ width: 220 }}
                      ariaLabel={t("llm.protocolLabel")}
                      value={provider}
                      onValueChange={(v) => {
                        const next = v as PiProviderKind;
                        const opt = PI_PROVIDER_OPTIONS.find((o) => o.value === next);
                        setProvider(next);
                        if (opt && isBlankOrKnownDefaultBaseUrl(baseUrl, PI_PROVIDER_OPTIONS)) setBaseUrl(opt.defaultBaseUrl);
                        setPiModels([]);
                        setPiFetchFailed(false);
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
                      className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
                      placeholder={PI_PROVIDER_OPTIONS.find((o) => o.value === provider)?.defaultBaseUrl ?? "https://api.openai.com/v1"}
                      value={baseUrl}
                      onChange={(e) => { setBaseUrl(e.target.value); setPiTestResult(null); }}
                      onBlur={() => { if (baseUrl.trim() && (hasDefaultApiKey || apiKeyDraft.trim() || provider === "ollama")) void fetchModelsFor("pi"); }}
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
                      className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
                      placeholder={hasDefaultApiKey ? "••••••••" : keyOptional ? "" : "sk-..."}
                      value={apiKeyDraft}
                      onChange={(e) => { setApiKeyDraft(e.target.value); setPiTestResult(null); }}
                      onBlur={() => { if (apiKeyDraft.trim() && baseUrl.trim()) void fetchModelsFor("pi"); }}
                      onPaste={() => window.setTimeout(() => { if (baseUrl.trim()) void fetchModelsFor("pi"); }, 50)}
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
                        onChange={(val) => { setPiModel(val); setPiTestResult(null); setDirty(true); }}
                        models={piChoiceItems}
                        loading={piFetching}
                        fetchFailed={piFetchFailed}
                        onFetchModels={() => void fetchModelsFor("pi")}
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
                allowOverflow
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
                <SettingRow
                  title={t("llm.shareEndpointLabel")}
                  meta={t("settings.skydiveModelHint")}
                  right={
                    <MacSwitch
                      checked={shareSkydive}
                      onCheckedChange={(checked) => {
                        setShareSkydive(checked);
                        setSkyTestResult(null);
                        setSkyFetchFailed(false);
                        setDirty(true);
                      }}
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
                          onValueChange={(v) => {
                            const next = v as SkydiveProviderKind;
                            const opt = SKYDIVE_PROVIDER_OPTIONS.find((o) => o.value === next);
                            setSkydiveProvider(next);
                            if (opt && isBlankOrKnownDefaultBaseUrl(skydiveBaseUrl, SKYDIVE_PROVIDER_OPTIONS)) setSkydiveBaseUrl(opt.defaultBaseUrl);
                            setSkyModels([]);
                            setSkyFetchFailed(false);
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
                          className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
                          placeholder={baseUrl || "https://api.deepseek.com/v1"}
                          value={skydiveBaseUrl}
                          onChange={(e) => { setSkydiveBaseUrl(e.target.value); setSkyTestResult(null); }}
                          onBlur={() => { if (skydiveBaseUrl.trim()) void fetchModelsFor("skydive"); }}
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
                          className="wb-input wb-mono !w-[clamp(220px,34vw,380px)] max-w-[58%] shrink-0"
                          placeholder={hasSkydiveApiKey ? "••••••••" : effectiveSkyProvider === "ollama" ? "" : "sk-..."}
                          value={skydiveApiKeyDraft}
                          onChange={(e) => { setSkydiveApiKeyDraft(e.target.value); setSkyTestResult(null); }}
                          onBlur={() => { if (skydiveApiKeyDraft.trim() && skydiveBaseUrl.trim()) void fetchModelsFor("skydive"); }}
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
                        onChange={(val) => {
                          setSkydiveModel(val);
                          setDialectOverride(null);
                          setSkyTestResult(null);
                          setConfirmNonAdapted(false);
                          setDirty(true);
                        }}
                        models={skyChoiceItems}
                        loading={shareSkydive ? piFetching : skyFetching}
                        fetchFailed={shareSkydive ? piFetchFailed : skyFetchFailed}
                        onFetchModels={() => void fetchModelsFor(shareSkydive ? "pi" : "skydive")}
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

            <Section id="settings-storage" title={t("settings.sectionStorage")}>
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
              <SettingsSecuritySection
                passwordConfigured={passwordConfigured}
                showCertTrustRow={showCertTrustRow}
              />
            )}

            <Section id="settings-runtime" title={t("settings.sectionCore")}>
              <SettingRow
                title={t("settings.coreStatus")}
                meta={coreVersion ? `v${coreVersion} · ${capabilities?.channel ?? "stable"}` : "—"}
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
            {extAfter.map((sec) => (
              <div key={sec.id} id={sec.id} className="scroll-mt-4">
                {sec.render(wbCtx)}
              </div>
            ))}
            {sectionsAfter}
          </div>
        </div>
      </div>
    </div>
  );
}

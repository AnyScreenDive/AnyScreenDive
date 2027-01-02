import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import type { WorkbenchContext } from "../extensions/types.ts";
import {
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
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { SettingsSecuritySection } from "./SettingsSecuritySection.tsx";
import { SettingsLlmSections } from "./settings/SettingsLlmSections.tsx";
import {
  fmtBytes,
  isBlankOrKnownDefaultBaseUrl,
  scrollBehavior,
  type SettingsExtraSection,
  type SettingsViewProps,
} from "./settings/settingsShared.tsx";
import {
  SettingsAppearanceSection,
  SettingsRuntimeSection,
  SettingsStorageSection,
} from "./settings/SettingsSystemSections.tsx";
import { useSettingsModelFetch } from "./settings/useSettingsModelFetch.ts";

export type { SettingsExtraSection, SettingsViewProps };

const EMPTY_SETTINGS_SECTIONS = [] as const;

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
  const [statefulKvCacheTouched, setStatefulKvCacheTouched] = useState(false);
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

  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState("settings-appearance");
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ignoreSpyUntilRef = useRef(0);

  const { cancelTargetFetch, fetchModelsFor, schedulePasteFetch } = useSettingsModelFetch({
    provider, baseUrl, apiKeyDraft, skydiveProvider, skydiveBaseUrl, skydiveApiKeyDraft,
    setPiModels, setPiFetching, setPiFetchFailed, setSkyModels, setSkyFetching, setSkyFetchFailed,
  });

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
    setStatefulKvCache((def?.statefulKvCache ?? pi?.statefulKvCache ?? sk?.statefulKvCache ?? llm.statefulKvCache) === true);
    setStatefulKvCacheTouched(false);
    setPiModel(pi?.model ?? llm.piModel ?? def?.model ?? "");
    setPiModels(pi?.availableModels ? [...pi.availableModels] : []);
    setPiThinkingLevel(pi?.thinkingLevel ?? llm.piThinkingLevel ?? "high");
    setSkydiveModel(sk?.model ?? llm.skydiveModel ?? def?.model ?? "");
    setSkydiveProvider(resolvedSkyProv);
    setSkydiveBaseUrl(resolvedSkyBase);
    setShareSkydive((!resolvedSkyBase || resolvedSkyBase.replace(/\/+$/, "") === resolvedBase.replace(/\/+$/, "")) && !sk?.hasApiKey);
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
    const isPi = target === "pi";
    const setTesting = isPi ? setTestingPi : setTestingSky;
    const setResult = isPi ? setPiTestResult : setSkyTestResult;
    setTesting(true);
    setResult(null);
    try {
      const key = (isPi ? apiKeyDraft : shareSkydive ? apiKeyDraft : skydiveApiKeyDraft).trim();
      const draft = isPi
        ? { provider, baseUrl: baseUrl.trim(), model: piModel.trim(), ...(key ? { apiKey: key } : {}) }
        : { provider: effectiveSkyProvider, baseUrl: effectiveSkyBaseUrl.trim(), model: skydiveModel.trim(), ...(key ? { apiKey: key } : {}) };
      const res = await coreApi.testLlm(isPi ? { target: "pi", pi: draft } : { target: "skydive", skydive: draft });
      const outcome = isPi ? res.pi : res.skydive;
      if (outcome) setResult(outcome);
    } catch (err) {
      setResult({ ok: false, latencyMs: 0, errorCode: "UNREACHABLE", detail: err instanceof Error ? err.message : "Probe failed" });
    } finally {
      setTesting(false);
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
      const savedDefKv = settings?.llm?.default?.statefulKvCache ?? settings?.llm?.statefulKvCache;
      const savedPiKv = settings?.llm?.pi?.statefulKvCache ?? savedDefKv;
      const savedSkyKv = settings?.llm?.skydive?.statefulKvCache ?? savedDefKv;
      const defKv = statefulKvCacheTouched ? statefulKvCache : savedDefKv;
      const piKv = statefulKvCacheTouched ? statefulKvCache : savedPiKv;
      const skyKv = statefulKvCacheTouched ? statefulKvCache : savedSkyKv;

      const defPatch: Record<string, unknown> = {
        provider, baseUrl: baseUrl.trim(), model: resolvedModel,
        ...(defKv !== undefined ? { statefulKvCache: defKv } : {}),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      };
      const piPatch: Record<string, unknown> = {
        provider, baseUrl: baseUrl.trim(), model: piModel.trim() || resolvedModel, thinkingLevel: piThinkingLevel,
        ...(piKv !== undefined ? { statefulKvCache: piKv } : {}),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        ...(mergedAvailable.length > 0 ? { availableModels: mergedAvailable } : {}),
      };
      const skyKey = shareSkydive ? apiKeyDraft.trim() : skydiveApiKeyDraft.trim();
      const skydivePatch: Record<string, unknown> = {
        provider: effectiveSkyProvider,
        baseUrl: effectiveSkyBaseUrl.trim() || baseUrl.trim(),
        model: skydiveModel.trim() || resolvedModel,
        dialect: skydiveDialect,
        ...(skyKv !== undefined ? { statefulKvCache: skyKv } : {}),
        ...(skyKey ? { apiKey: skyKey } : {}),
      };

      await coreApi.patchSettings({ llm: { default: defPatch, pi: piPatch, skydive: skydivePatch } });
      setApiKeyDraft("");
      setSkydiveApiKeyDraft("");
      setStatefulKvCacheTouched(false);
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

  const renderIndexButtons = () =>
    indexGroups.map((g) => (
      <button key={g.id} type="button" className={`wb-index-btn${activeGroup === g.id ? " is-active" : ""}`} onClick={() => jumpTo(g.id)}>
        {g.label}
      </button>
    ));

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
        <div className="wb-settings-index-inner">{renderIndexButtons()}</div>
      </nav>
      <div ref={scrollContainerRef} className="wb-scroll-page wb-scroll-hidden">
        <div className="wb-settings-layout pb-8">
          <nav className="wb-settings-rail" aria-label={t("settings.title")}>{renderIndexButtons()}</nav>
          <div className="wb-settings-main">
            {sectionsBefore}
            {extBefore.map((sec) => <div key={sec.id} id={sec.id} className="scroll-mt-4">{sec.render(wbCtx)}</div>)}
            <SettingsAppearanceSection themePref={themePref} language={language} onThemePrefChange={setThemePref} onLanguageChange={setLanguage} />
            <SettingsLlmSections
              language={language} highlightedSection={highlightedSection}
              provider={provider} baseUrl={baseUrl} apiKeyDraft={apiKeyDraft}
              hasDefaultApiKey={Boolean(settings?.llm?.default?.hasApiKey ?? settings?.llm?.hasApiKey)}
              keyOptional={provider === "ollama"}
              piModel={piModel} piThinkingLevel={piThinkingLevel} piChoiceItems={piChoiceItems}
              piFetching={piFetching} piFetchFailed={piFetchFailed} testingPi={testingPi} piTestResult={piTestResult}
              shareSkydive={shareSkydive} skydiveProvider={skydiveProvider} effectiveSkyProvider={effectiveSkyProvider}
              skydiveBaseUrl={skydiveBaseUrl} skydiveApiKeyDraft={skydiveApiKeyDraft}
              hasSkydiveApiKey={Boolean(settings?.llm?.skydive?.hasApiKey ?? settings?.llm?.hasSkydiveApiKey)}
              skydiveModel={skydiveModel} skydiveDialect={skydiveDialect} skydiveAdapted={skydiveAdapted}
              skyChoiceItems={skyChoiceItems} skyFetching={skyFetching} skyFetchFailed={skyFetchFailed}
              testingSky={testingSky} skyTestResult={skyTestResult}
              statefulKvCache={statefulKvCache} confirmNonAdapted={confirmNonAdapted} dirty={dirty} saving={saving}
              onMarkDirty={() => setDirty(true)}
              onSubmit={(e) => void handleSaveLlm(e)}
              onPersist={() => void persistLlmSettings()}
              onTestTarget={(target) => void handleTestTarget(target)}
              onFetchModels={(target) => void fetchModelsFor(target)}
              onSchedulePasteFetch={schedulePasteFetch}
              onPiProviderChange={(next) => {
                const opt = PI_PROVIDER_OPTIONS.find((o) => o.value === next);
                cancelTargetFetch("pi"); setProvider(next);
                if (opt && isBlankOrKnownDefaultBaseUrl(baseUrl, PI_PROVIDER_OPTIONS)) setBaseUrl(opt.defaultBaseUrl);
                setPiModels([]); setPiFetchFailed(false); setPiTestResult(null); setDirty(true);
              }}
              onBaseUrlChange={(val) => { cancelTargetFetch("pi"); setBaseUrl(val); setPiTestResult(null); }}
              onApiKeyChange={(val) => { cancelTargetFetch("pi"); setApiKeyDraft(val); setPiTestResult(null); }}
              onPiModelChange={(val) => { setPiModel(val); setPiTestResult(null); setDirty(true); }}
              onPiThinkingLevelChange={(val) => { setPiThinkingLevel(val); setDirty(true); }}
              onShareSkydiveChange={(checked) => { cancelTargetFetch("skydive"); setShareSkydive(checked); setSkyTestResult(null); setSkyFetchFailed(false); setDirty(true); }}
              onSkydiveProviderChange={(next) => {
                const opt = SKYDIVE_PROVIDER_OPTIONS.find((o) => o.value === next);
                cancelTargetFetch("skydive"); setSkydiveProvider(next);
                if (opt && isBlankOrKnownDefaultBaseUrl(skydiveBaseUrl, SKYDIVE_PROVIDER_OPTIONS)) setSkydiveBaseUrl(opt.defaultBaseUrl);
                setSkyModels([]); setSkyFetchFailed(false); setSkyTestResult(null); setDirty(true);
              }}
              onSkydiveBaseUrlChange={(val) => { cancelTargetFetch("skydive"); setSkydiveBaseUrl(val); setSkyTestResult(null); }}
              onSkydiveApiKeyChange={(val) => { cancelTargetFetch("skydive"); setSkydiveApiKeyDraft(val); setSkyTestResult(null); }}
              onSkydiveModelChange={(val) => { setSkydiveModel(val); setDialectOverride(null); setSkyTestResult(null); setConfirmNonAdapted(false); setDirty(true); }}
              onStatefulKvCacheChange={(checked) => { setStatefulKvCache(checked); setStatefulKvCacheTouched(true); setDirty(true); }}
              onDialectOverrideChange={(dialect) => { setDialectOverride(dialect); setDirty(true); }}
              onCancelNonAdapted={() => setConfirmNonAdapted(false)}
            />
            <SettingsStorageSection quota={storage ?? settings?.storage} cleaning={cleaning} onCleanup={(target) => void handleCleanup(target)} extraStorageRows={extraStorageRows} />
            {showSecuritySection && <SettingsSecuritySection passwordConfigured={passwordConfigured} showCertTrustRow={showCertTrustRow} />}
            <SettingsRuntimeSection capabilities={capabilities} coreOnline={wsConnected && Boolean(capabilities)} runtimeExtra={runtimeExtra} />
            {extraSections?.map((sec) => <div key={sec.id} id={sec.id} className="scroll-mt-4">{sec.content}</div>)}
            {extAfter.map((sec) => <div key={sec.id} id={sec.id} className="scroll-mt-4">{sec.render(wbCtx)}</div>)}
            {sectionsAfter}
          </div>
        </div>
      </div>
    </div>
  );
}

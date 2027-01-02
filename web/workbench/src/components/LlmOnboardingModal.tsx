import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { AlertTriangle, CheckCircle2, Eye, Loader2, Sparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";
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
import type { LlmListModelsResponseDTO, LlmTestTargetDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { ModelComboboxField } from "./ModelComboboxField.tsx";
import { MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

export interface LlmOnboardingModalProps {
  readonly open: boolean;
}

export function LlmOnboardingModal({ open }: LlmOnboardingModalProps) {
  const { t } = useTranslation();
  const {
    language,
    settings,
    refreshSettingsAndStorage,
    refreshLlmHealth,
    dismissLlmOnboarding,
    addToast,
  } = useWorkbenchStore();

  const [piProvider, setPiProvider] = useState<PiProviderKind>("openai-responses");
  const [piBaseUrl, setPiBaseUrl] = useState("https://api.openai.com/v1");
  const [piUrlEdited, setPiUrlEdited] = useState(false);
  const [piModel, setPiModel] = useState("");
  const [piApiKey, setPiApiKey] = useState("");
  const [piModels, setPiModels] = useState<string[]>([]);
  const [piFetching, setPiFetching] = useState(false);
  const [piFetchFailed, setPiFetchFailed] = useState(false);
  const lastPiFetchKeyRef = useRef("");
  const piFetchAbortRef = useRef<AbortController | null>(null);
  const piPasteTimerRef = useRef<number | null>(null);

  const [shareWithPi, setShareWithPi] = useState(true);
  const [skyProvider, setSkyProvider] = useState<SkydiveProviderKind>("deepseek");
  const [skyBaseUrl, setSkyBaseUrl] = useState("https://api.deepseek.com/v1");
  const [skyUrlEdited, setSkyUrlEdited] = useState(false);
  const [skyModel, setSkyModel] = useState("");
  const [skyApiKey, setSkyApiKey] = useState("");
  const [skyDialect, setSkyDialect] = useState<SkydiveDialectKind>("deepseek");
  const [skyModels, setSkyModels] = useState<string[]>([]);
  const [skyFetching, setSkyFetching] = useState(false);
  const [skyFetchFailed, setSkyFetchFailed] = useState(false);
  const lastSkyFetchKeyRef = useRef("");
  const skyFetchAbortRef = useRef<AbortController | null>(null);
  const skyPasteTimerRef = useRef<number | null>(null);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [piResult, setPiResult] = useState<LlmTestTargetDTO | null>(null);
  const [skyResult, setSkyResult] = useState<LlmTestTargetDTO | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);
  const [confirmNonAdapted, setConfirmNonAdapted] = useState(false);

  const cancelTargetFetch = useCallback((target: "pi" | "skydive") => {
    const abortRef = target === "pi" ? piFetchAbortRef : skyFetchAbortRef;
    const timerRef = target === "pi" ? piPasteTimerRef : skyPasteTimerRef;
    const lastKeyRef = target === "pi" ? lastPiFetchKeyRef : lastSkyFetchKeyRef;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    lastKeyRef.current = "";
    if (target === "pi") setPiFetching(false);
    else setSkyFetching(false);
  }, []);

  useEffect(() => {
    if (!open) {
      cancelTargetFetch("pi");
      cancelTargetFetch("skydive");
      return;
    }
    setPiResult(null);
    setSkyResult(null);
    setProbeFailed(false);
    setConfirmNonAdapted(false);
    setPiFetchFailed(false);
    setSkyFetchFailed(false);
    return () => {
      if (piPasteTimerRef.current !== null) {
        window.clearTimeout(piPasteTimerRef.current);
        piPasteTimerRef.current = null;
      }
      if (skyPasteTimerRef.current !== null) {
        window.clearTimeout(skyPasteTimerRef.current);
        skyPasteTimerRef.current = null;
      }
      piFetchAbortRef.current?.abort();
      piFetchAbortRef.current = null;
      skyFetchAbortRef.current?.abort();
      skyFetchAbortRef.current = null;
    };
  }, [open, cancelTargetFetch]);

  const effectiveSkyProvider: SkydiveProviderKind = shareWithPi
    ? mapPiProviderForSkydive(piProvider)
    : skyProvider;
  const effectiveSkyBaseUrl = (shareWithPi ? piBaseUrl : skyBaseUrl).trim();
  const effectiveSkyKey = (shareWithPi ? piApiKey : skyApiKey).trim();
  const skyAdapted = isAdaptedSkydiveModel(skyModel);
  const piKeyOptional = piProvider === "ollama";
  const skyKeyOptional = effectiveSkyProvider === "ollama";

  const piChoiceItems = useMemo(() => piModels.map((id) => ({ id })), [piModels]);
  const skyChoiceItems = useMemo(
    () => sortSkydiveModels(shareWithPi ? piModels : skyModels),
    [shareWithPi, piModels, skyModels],
  );

  const fetchModelsFor = useCallback(
    async (target: "pi" | "skydive", force = false) => {
      const prov = target === "pi" ? piProvider : skyProvider;
      const url = (target === "pi" ? piBaseUrl : skyBaseUrl).trim();
      const key = (target === "pi" ? piApiKey : skyApiKey).trim();
      const keyOptional = prov === "ollama";
      const abortRef = target === "pi" ? piFetchAbortRef : skyFetchAbortRef;
      const lastKeyRef = target === "pi" ? lastPiFetchKeyRef : lastSkyFetchKeyRef;
      const setModels = target === "pi" ? setPiModels : setSkyModels;
      const setFetching = target === "pi" ? setPiFetching : setSkyFetching;
      const setFetchFailed = target === "pi" ? setPiFetchFailed : setSkyFetchFailed;

      if (!url || (!key && !keyOptional)) {
        cancelTargetFetch(target);
        if (force) addToast("info", t("llm.fetchFailedManualHint"));
        return;
      }
      const sig = `${prov}|${url}|${key}`;
      if (!force && lastKeyRef.current === sig) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      lastKeyRef.current = sig;
      setFetching(true);
      setFetchFailed(false);
      try {
        const response = await fetch("/api/v1/settings/list-models", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target,
            provider: prov,
            baseUrl: url,
            ...(key ? { apiKey: key } : {}),
          }),
          signal: controller.signal,
        });
        if (controller.signal.aborted || abortRef.current !== controller) return;
        const raw = await response.text();
        let parsed: Partial<LlmListModelsResponseDTO> | null = null;
        if (raw) {
          try {
            parsed = JSON.parse(raw) as Partial<LlmListModelsResponseDTO>;
          } catch {
            parsed = null;
          }
        }
        if (controller.signal.aborted || abortRef.current !== controller) return;
        const models = Array.isArray(parsed?.models) ? parsed.models : [];
        if (response.ok && parsed?.ok && models.length > 0) {
          setModels(models);
          setFetchFailed(false);
        } else {
          setModels([]);
          setFetchFailed(true);
          if (lastKeyRef.current === sig) lastKeyRef.current = "";
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          abortRef.current !== controller ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        setModels([]);
        setFetchFailed(true);
        if (lastKeyRef.current === sig) lastKeyRef.current = "";
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setFetching(false);
        }
      }
    },
    [piProvider, piBaseUrl, piApiKey, skyProvider, skyBaseUrl, skyApiKey, cancelTargetFetch, addToast, t],
  );

  const schedulePasteFetch = (target: "pi" | "skydive") => {
    const timerRef = target === "pi" ? piPasteTimerRef : skyPasteTimerRef;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void fetchModelsFor(target);
    }, 50);
  };

  const buildDrafts = () => ({
    pi: {
      provider: piProvider,
      baseUrl: piBaseUrl.trim(),
      model: piModel.trim(),
      ...(piApiKey.trim() ? { apiKey: piApiKey.trim() } : {}),
    },
    skydive: {
      provider: effectiveSkyProvider,
      baseUrl: effectiveSkyBaseUrl,
      model: skyModel.trim(),
      ...(effectiveSkyKey ? { apiKey: effectiveSkyKey } : {}),
    },
  });

  const runProbe = async (): Promise<boolean> => {
    setTesting(true);
    setProbeFailed(false);
    setPiResult(null);
    setSkyResult(null);
    try {
      const drafts = buildDrafts();
      const res = await coreApi.testLlm({ target: "both", pi: drafts.pi, skydive: drafts.skydive });
      if (res.pi) setPiResult(res.pi);
      if (res.skydive) setSkyResult(res.skydive);
      const allOk = Boolean(res.pi?.ok && res.skydive?.ok);
      if (!allOk) setProbeFailed(true);
      return allOk;
    } catch (err) {
      setProbeFailed(true);
      setPiResult({
        ok: false,
        latencyMs: 0,
        errorCode: "UNREACHABLE",
        detail: err instanceof Error ? err.message : "Probe request failed",
      });
      return false;
    } finally {
      setTesting(false);
    }
  };

  const persistSettings = async () => {
    const drafts = buildDrafts();
    const resolvedPiModel = drafts.pi.model;
    const resolvedSkyModel = drafts.skydive.model || resolvedPiModel;
    if (!resolvedPiModel) {
      addToast("error", t("settings.modelRequired"));
      return;
    }
    setSaving(true);
    try {
      const mergedAvailable = [...new Set([resolvedPiModel, ...piModels].filter(Boolean))].slice(0, 200);
      const savedDefaultKv = settings?.llm?.default?.statefulKvCache ?? settings?.llm?.statefulKvCache;
      const savedPiKv = settings?.llm?.pi?.statefulKvCache ?? savedDefaultKv;
      const savedSkyKv = settings?.llm?.skydive?.statefulKvCache ?? savedDefaultKv;
      const defPatch: Record<string, unknown> = {
        provider: drafts.pi.provider,
        baseUrl: drafts.pi.baseUrl,
        model: resolvedPiModel,
        ...(savedDefaultKv !== undefined ? { statefulKvCache: savedDefaultKv } : {}),
        ...(drafts.pi.apiKey ? { apiKey: drafts.pi.apiKey } : {}),
      };
      const piPatch: Record<string, unknown> = {
        provider: drafts.pi.provider,
        baseUrl: drafts.pi.baseUrl,
        model: resolvedPiModel,
        thinkingLevel: settings?.llm?.pi?.thinkingLevel ?? "high",
        ...(savedPiKv !== undefined ? { statefulKvCache: savedPiKv } : {}),
        ...(drafts.pi.apiKey ? { apiKey: drafts.pi.apiKey } : {}),
        ...(mergedAvailable.length > 0 ? { availableModels: mergedAvailable } : {}),
      };
      const skyPatch: Record<string, unknown> = {
        provider: drafts.skydive.provider,
        baseUrl: drafts.skydive.baseUrl,
        model: resolvedSkyModel,
        dialect: skyDialect,
        ...(savedSkyKv !== undefined ? { statefulKvCache: savedSkyKv } : {}),
        ...(drafts.skydive.apiKey ? { apiKey: drafts.skydive.apiKey } : {}),
      };
      await coreApi.patchSettings({ llm: { default: defPatch, pi: piPatch, skydive: skyPatch } });
      await refreshSettingsAndStorage();
      await refreshLlmHealth();
      dismissLlmOnboarding();
      addToast("success", t("settings.saved"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
      setConfirmNonAdapted(false);
    }
  };

  const handleSaveRequest = async (skipProbe: boolean) => {
    if (!piModel.trim()) {
      addToast("error", t("settings.modelRequired"));
      return;
    }
    if (!skipProbe) {
      const ok = await runProbe();
      if (!ok) return;
    }
    if (skyModel.trim() && !skyAdapted && !confirmNonAdapted) {
      setConfirmNonAdapted(true);
      return;
    }
    await persistSettings();
  };

  const renderResultBadge = (res: LlmTestTargetDTO | null, isVision: boolean) => {
    if (!res) return null;
    if (res.ok) {
      return (
        <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-wb-green wb-tabular">
          <CheckCircle2 size={13} className="shrink-0" />
          <span>
            {isVision
              ? t("llm.visionVerifiedMs", { ms: res.latencyMs })
              : t("llm.connectedMs", { ms: res.latencyMs })}
          </span>
        </div>
      );
    }
    return (
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-wb-red">
        <AlertTriangle size={13} className="shrink-0" />
        <span className="break-words">{formatProbeError(res, language)}</span>
      </div>
    );
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) dismissLlmOnboarding();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="wb-modal-scrim" />
        <div className="fixed inset-0 z-[910] flex items-center justify-center p-4 pointer-events-none">
          <Dialog.Popup className="wb-llm-modal-card" data-testid="llm-onboarding-modal">
            <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3.5 border-b-[0.5px] border-wb-sep shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-[11px] bg-wb-accent-soft border-[0.5px] border-wb-accent-border text-wb-accent flex items-center justify-center shrink-0">
                  <Sparkles size={18} />
                </div>
                <div className="min-w-0">
                  <Dialog.Title className="m-0 text-[16px] font-semibold tracking-[-0.02em] text-wb-text">
                    {t("llm.modalTitle")}
                  </Dialog.Title>
                  <Dialog.Description className="m-0 mt-0.5 text-[12px] text-wb-muted">
                    {t("llm.modalSubtitle")}
                  </Dialog.Description>
                </div>
              </div>
              <button
                type="button"
                aria-label={t("common.close")}
                className="wb-pill-btn is-icon-only !border-transparent !bg-transparent hover:!bg-wb-hover outline-none focus-visible:ring-2 focus-visible:ring-wb-accent/40"
                onClick={() => dismissLlmOnboarding()}
              >
                <X size={14} />
              </button>
            </div>

            <div className="px-5 sm:px-6 py-4 overflow-y-auto wb-scroll-hidden flex-1 flex flex-col gap-3.5">
              {/* Pi Card */}
              <div className="wb-llm-group-card">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-wb-text tracking-[-0.01em]">{t("llm.piCardTitle")}</div>
                    <div className="text-[11.5px] text-wb-muted mt-0.5 leading-snug">{t("llm.piCardHint")}</div>
                  </div>
                  <MacSelect
                    className="w-full sm:w-[168px] shrink-0"
                    ariaLabel={t("llm.protocolLabel")}
                    value={piProvider}
                    onValueChange={(v) => {
                      const next = v as PiProviderKind;
                      const opt = PI_PROVIDER_OPTIONS.find((o) => o.value === next);
                      cancelTargetFetch("pi");
                      setPiProvider(next);
                      if (opt && !piUrlEdited) setPiBaseUrl(opt.defaultBaseUrl);
                      setPiModels([]);
                      setPiFetchFailed(false);
                      setPiResult(null);
                      setProbeFailed(false);
                    }}
                    options={PI_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className="text-[11px] font-medium text-wb-muted">{t("llm.baseUrlLabel")}</span>
                    <input
                      type="url"
                      data-testid="onboarding-pi-baseurl"
                      className="wb-input wb-mono min-w-0"
                      value={piBaseUrl}
                      onChange={(e) => {
                        cancelTargetFetch("pi");
                        setPiBaseUrl(e.target.value);
                        setPiUrlEdited(true);
                        setPiResult(null);
                        setProbeFailed(false);
                      }}
                      onBlur={() => void fetchModelsFor("pi")}
                    />
                  </label>
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className="text-[11px] font-medium text-wb-muted">
                      {t("llm.apiKeyLabel")}
                      {piKeyOptional && <span className="ml-1.5 text-wb-faint">({t("llm.apiKeyOptional")})</span>}
                    </span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      data-testid="onboarding-pi-apikey"
                      className="wb-input wb-mono min-w-0"
                      placeholder={piKeyOptional ? t("llm.apiKeyOptional") : t("llm.apiKeyPlaceholder")}
                      value={piApiKey}
                      onChange={(e) => {
                        cancelTargetFetch("pi");
                        setPiApiKey(e.target.value);
                        setPiResult(null);
                        setProbeFailed(false);
                      }}
                      onBlur={() => void fetchModelsFor("pi")}
                      onPaste={() => schedulePasteFetch("pi")}
                    />
                  </label>
                </div>

                <div className="flex flex-col gap-1 min-w-0">
                  <span className="text-[11px] font-medium text-wb-muted">{t("llm.defaultModelLabel")}</span>
                  <ModelComboboxField
                    value={piModel}
                    onChange={(val) => { setPiModel(val); setPiResult(null); setProbeFailed(false); }}
                    models={piChoiceItems}
                    loading={piFetching}
                    fetchFailed={piFetchFailed}
                    onFetchModels={() => void fetchModelsFor("pi", true)}
                    placeholder={t("llm.modelPlaceholder")}
                    testId="onboarding-pi-model"
                    fetchTestId="onboarding-pi-fetch"
                    menuTestId="onboarding-pi-menu"
                  />
                  <span className="text-[11px] text-wb-faint">{t("llm.defaultModelHint")}</span>
                </div>

                {renderResultBadge(piResult, false)}
              </div>

              {/* Skydive Card */}
              <div className="wb-llm-group-card">
                <div className="flex flex-col gap-1">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-wb-text tracking-[-0.01em] whitespace-nowrap">
                      <Eye size={13.5} className="text-wb-accent shrink-0" />
                      <span>{t("llm.skydiveCardTitle")}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[11.5px] text-wb-muted whitespace-nowrap">{t("llm.shareEndpointLabel")}</span>
                      <MacSwitch
                        checked={shareWithPi}
                        onCheckedChange={(checked) => {
                          cancelTargetFetch("skydive");
                          setShareWithPi(checked);
                          setSkyResult(null);
                          setProbeFailed(false);
                          setSkyFetchFailed(false);
                        }}
                        ariaLabel={t("llm.shareEndpointLabel")}
                      />
                    </div>
                  </div>
                  <div className="text-[11.5px] text-wb-muted leading-snug">{t("llm.skydiveCardHint")}</div>
                </div>

                {!shareWithPi && (
                  <div className="grid grid-cols-1 sm:grid-cols-[152px_minmax(0,1fr)_minmax(0,1fr)] gap-3">
                    <div className="flex flex-col gap-1 min-w-0">
                      <span className="text-[11px] font-medium text-wb-muted">{t("llm.protocolLabel")}</span>
                      <MacSelect
                        ariaLabel={t("llm.protocolLabel")}
                        value={skyProvider}
                        onValueChange={(v) => {
                          const next = v as SkydiveProviderKind;
                          const opt = SKYDIVE_PROVIDER_OPTIONS.find((o) => o.value === next);
                          cancelTargetFetch("skydive");
                          setSkyProvider(next);
                          if (opt && !skyUrlEdited) setSkyBaseUrl(opt.defaultBaseUrl);
                          setSkyModels([]);
                          setSkyFetchFailed(false);
                          setSkyResult(null);
                          setProbeFailed(false);
                        }}
                        options={SKYDIVE_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                      />
                    </div>
                    <label className="flex flex-col gap-1 min-w-0">
                      <span className="text-[11px] font-medium text-wb-muted">{t("llm.baseUrlLabel")}</span>
                      <input
                        type="url"
                        className="wb-input wb-mono min-w-0"
                        value={skyBaseUrl}
                        onChange={(e) => {
                          cancelTargetFetch("skydive");
                          setSkyBaseUrl(e.target.value);
                          setSkyUrlEdited(true);
                          setSkyResult(null);
                          setProbeFailed(false);
                        }}
                        onBlur={() => void fetchModelsFor("skydive")}
                      />
                    </label>
                    <label className="flex flex-col gap-1 min-w-0">
                      <span className="text-[11px] font-medium text-wb-muted">
                        {t("llm.apiKeyLabel")}
                        {skyKeyOptional && <span className="ml-1.5 text-wb-faint">({t("llm.apiKeyOptional")})</span>}
                      </span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        className="wb-input wb-mono min-w-0"
                        placeholder={skyKeyOptional ? t("llm.apiKeyOptional") : t("llm.apiKeyPlaceholder")}
                        value={skyApiKey}
                        onChange={(e) => {
                          cancelTargetFetch("skydive");
                          setSkyApiKey(e.target.value);
                          setSkyResult(null);
                          setProbeFailed(false);
                        }}
                        onBlur={() => void fetchModelsFor("skydive")}
                        onPaste={() => schedulePasteFetch("skydive")}
                      />
                    </label>
                  </div>
                )}

                <div className="flex flex-col gap-1 min-w-0">
                  <span className="text-[11px] font-medium text-wb-muted">{t("llm.visionModelLabel")}</span>
                  <ModelComboboxField
                    value={skyModel}
                    onChange={(val) => {
                      setSkyModel(val);
                      setSkyDialect(inferSkydiveDialect(val));
                      setSkyResult(null);
                      setProbeFailed(false);
                      setConfirmNonAdapted(false);
                    }}
                    models={skyChoiceItems}
                    loading={shareWithPi ? piFetching : skyFetching}
                    fetchFailed={shareWithPi ? piFetchFailed : skyFetchFailed}
                    onFetchModels={() => void fetchModelsFor(shareWithPi ? "pi" : "skydive", true)}
                    placeholder={t("llm.modelPlaceholder")}
                    testId="onboarding-skydive-model"
                    fetchTestId="onboarding-skydive-fetch"
                    menuTestId="onboarding-skydive-menu"
                  />
                </div>

                {!skyAdapted && (
                  <div className="wb-llm-amber-note" data-testid="onboarding-non-adapted-warning">
                    <AlertTriangle size={14} className="text-wb-orange shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-semibold text-wb-text">{t("llm.nonAdaptedTitle")}</div>
                      <div className="text-wb-muted mt-0.5">{t("llm.nonAdaptedBody")}</div>
                    </div>
                  </div>
                )}

                {renderResultBadge(skyResult, true)}
              </div>

              {confirmNonAdapted && (
                <div className="wb-llm-amber-note !items-center justify-between gap-3" data-testid="onboarding-non-adapted-confirm">
                  <div className="min-w-0">
                    <div className="font-semibold text-wb-text">{t("llm.nonAdaptedConfirmTitle")}</div>
                    <div className="text-wb-muted mt-0.5">{t("llm.nonAdaptedConfirmBody")}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button type="button" className="wb-pill-btn is-compact" onClick={() => setConfirmNonAdapted(false)}>
                      {t("llm.backToEdit")}
                    </button>
                    <button type="button" className="wb-pill-btn is-compact is-primary" disabled={saving} onClick={() => void persistSettings()}>
                      {saving ? t("common.saving") : t("llm.confirmContinue")}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 px-6 py-3.5 border-t-[0.5px] border-wb-sep bg-wb-bar/60 shrink-0">
              <button type="button" className="wb-link-btn is-muted" onClick={() => dismissLlmOnboarding()}>
                {t("llm.configureLater")}
              </button>
              <div className="flex items-center gap-2">
                {probeFailed && (
                  <button
                    type="button"
                    data-testid="onboarding-save-anyway"
                    className="wb-pill-btn is-compact"
                    disabled={saving || testing}
                    onClick={() => void handleSaveRequest(true)}
                  >
                    {t("llm.saveAnyway")}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="onboarding-test-only"
                  className="wb-pill-btn is-compact"
                  disabled={testing || saving}
                  onClick={() => void runProbe()}
                >
                  {testing && <Loader2 size={12} className="wb-spin" />}
                  <span>{testing ? t("llm.testing") : t("llm.testOnly")}</span>
                </button>
                <button
                  type="button"
                  data-testid="onboarding-test-and-save"
                  className="wb-pill-btn is-compact is-primary"
                  disabled={testing || saving}
                  onClick={() => void handleSaveRequest(false)}
                >
                  {(testing || saving) && <Loader2 size={12} className="wb-spin" />}
                  <span>{saving ? t("common.saving") : t("llm.testAndSave")}</span>
                </button>
              </div>
            </div>
          </Dialog.Popup>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

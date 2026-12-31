import { useEffect, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { AlertTriangle, CheckCircle2, Eye, Loader2, Sparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";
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
import { coreApi } from "../store/apiClient.ts";
import type { LlmTestTargetDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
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
  const isZh = language === "zh-CN";

  const [piProvider, setPiProvider] = useState<PiProviderKind>("openai-responses");
  const [piBaseUrl, setPiBaseUrl] = useState("https://api.openai.com/v1");
  const [piModel, setPiModel] = useState("gpt-6.2-sol");
  const [piApiKey, setPiApiKey] = useState("");

  const [shareWithPi, setShareWithPi] = useState(true);
  const [skyProvider, setSkyProvider] = useState<SkydiveProviderKind>("deepseek");
  const [skyBaseUrl, setSkyBaseUrl] = useState("https://api.deepseek.com/v1");
  const [skyModel, setSkyModel] = useState("deepseek-flash");
  const [skyApiKey, setSkyApiKey] = useState("");
  const [skyDialect, setSkyDialect] = useState<SkydiveDialectKind>("deepseek");

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [piResult, setPiResult] = useState<LlmTestTargetDTO | null>(null);
  const [skyResult, setSkyResult] = useState<LlmTestTargetDTO | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);
  const [confirmNonAdapted, setConfirmNonAdapted] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPiResult(null);
    setSkyResult(null);
    setProbeFailed(false);
    setConfirmNonAdapted(false);
  }, [open]);

  const effectiveSkyProvider: SkydiveProviderKind = shareWithPi
    ? mapPiProviderForSkydive(piProvider)
    : skyProvider;
  const effectiveSkyBaseUrl = (shareWithPi ? piBaseUrl : skyBaseUrl).trim();
  const effectiveSkyKey = (shareWithPi ? piApiKey : skyApiKey).trim();
  const skyAdapted = isAdaptedSkydiveModel(skyModel);
  const piKeyOptional = piProvider === "ollama";
  const skyKeyOptional = effectiveSkyProvider === "ollama";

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
    if (!drafts.pi.model || !drafts.skydive.model) {
      addToast("error", t("settings.modelRequired"));
      return;
    }
    setSaving(true);
    try {
      const defPatch: Record<string, unknown> = {
        provider: drafts.pi.provider,
        baseUrl: drafts.pi.baseUrl,
        model: drafts.pi.model,
        statefulKvCache: false,
        ...(drafts.pi.apiKey ? { apiKey: drafts.pi.apiKey } : {}),
      };
      const piPatch: Record<string, unknown> = {
        ...defPatch,
        thinkingLevel: settings?.llm?.pi?.thinkingLevel ?? "high",
      };
      const skyPatch: Record<string, unknown> = {
        provider: drafts.skydive.provider,
        baseUrl: drafts.skydive.baseUrl,
        model: drafts.skydive.model,
        dialect: skyDialect,
        statefulKvCache: false,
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
    if (!piModel.trim() || !skyModel.trim()) {
      addToast("error", t("settings.modelRequired"));
      return;
    }
    if (!skipProbe) {
      const ok = await runProbe();
      if (!ok) return;
    }
    if (!skyAdapted && !confirmNonAdapted) {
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

            <div className="px-6 py-4 overflow-y-auto flex-1 flex flex-col gap-3.5">
              {/* Pi Card */}
              <div className="wb-llm-group-card">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold text-wb-text tracking-[-0.01em]">{t("llm.piCardTitle")}</div>
                    <div className="text-[11.5px] text-wb-muted">{t("llm.piCardHint")}</div>
                  </div>
                  <MacSelect
                    style={{ width: 168 }}
                    ariaLabel={t("llm.protocolLabel")}
                    value={piProvider}
                    onValueChange={(v) => {
                      const next = v as PiProviderKind;
                      const opt = PI_PROVIDER_OPTIONS.find((o) => o.value === next);
                      setPiProvider(next);
                      if (opt) {
                        setPiBaseUrl(opt.defaultBaseUrl);
                        setPiModel(opt.defaultModel);
                      }
                      setPiResult(null);
                      setProbeFailed(false);
                    }}
                    options={PI_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                  />
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {PI_RECOMMENDED_PRESETS.map((p) => {
                    const active = piProvider === p.provider && piModel.trim() === p.model;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`wb-preset-chip${active ? " is-active" : ""}${p.recommended ? " is-recommended" : ""}`}
                        onClick={() => {
                          setPiProvider(p.provider);
                          setPiBaseUrl(p.baseUrl);
                          setPiModel(p.model);
                          setPiResult(null);
                          setProbeFailed(false);
                        }}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className="text-[11px] font-medium text-wb-muted">{t("llm.baseUrlLabel")}</span>
                    <input
                      type="url"
                      className="wb-input wb-mono min-w-0"
                      value={piBaseUrl}
                      onChange={(e) => { setPiBaseUrl(e.target.value); setPiResult(null); setProbeFailed(false); }}
                    />
                  </label>
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className="text-[11px] font-medium text-wb-muted">{t("llm.modelLabel")}</span>
                    <input
                      type="text"
                      className="wb-input wb-mono min-w-0"
                      value={piModel}
                      onChange={(e) => { setPiModel(e.target.value); setPiResult(null); setProbeFailed(false); }}
                    />
                  </label>
                </div>

                <label className="flex flex-col gap-1 min-w-0">
                  <span className="text-[11px] font-medium text-wb-muted">
                    {t("llm.apiKeyLabel")}
                    {piKeyOptional && <span className="ml-1.5 text-wb-faint">({t("llm.apiKeyOptional")})</span>}
                  </span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    className="wb-input wb-mono"
                    placeholder={piKeyOptional ? t("llm.apiKeyOptional") : t("llm.apiKeyPlaceholder")}
                    value={piApiKey}
                    onChange={(e) => { setPiApiKey(e.target.value); setPiResult(null); setProbeFailed(false); }}
                  />
                </label>

                {renderResultBadge(piResult, false)}
              </div>

              {/* Skydive Card */}
              <div className="wb-llm-group-card">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-wb-text tracking-[-0.01em]">
                      <Eye size={13.5} className="text-wb-accent shrink-0" />
                      <span>{t("llm.skydiveCardTitle")}</span>
                    </div>
                    <div className="text-[11.5px] text-wb-muted mt-0.5">{t("llm.skydiveCardHint")}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 pt-0.5">
                    <span className="text-[11.5px] text-wb-muted whitespace-nowrap">{t("llm.shareEndpointLabel")}</span>
                    <MacSwitch
                      checked={shareWithPi}
                      onCheckedChange={(checked) => {
                        setShareWithPi(checked);
                        setSkyResult(null);
                        setProbeFailed(false);
                      }}
                      ariaLabel={t("llm.shareEndpointLabel")}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {SKYDIVE_RECOMMENDED_PRESETS.map((p) => {
                    const active = skyModel.trim() === p.model;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        title={isZh ? p.noteZh : p.noteEn}
                        className={`wb-preset-chip${active ? " is-active" : ""}${p.recommended ? " is-recommended" : ""}`}
                        onClick={() => {
                          setSkyModel(p.model);
                          setSkyDialect(p.dialect);
                          if (!shareWithPi) {
                            setSkyProvider(p.provider);
                            setSkyBaseUrl(p.baseUrl);
                          } else if (p.provider === "ollama") {
                            setShareWithPi(false);
                            setSkyProvider("ollama");
                            setSkyBaseUrl(p.baseUrl);
                          }
                          setSkyResult(null);
                          setProbeFailed(false);
                          setConfirmNonAdapted(false);
                        }}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className="text-[11px] font-medium text-wb-muted">{t("llm.modelLabel")}</span>
                    <input
                      type="text"
                      data-testid="onboarding-skydive-model"
                      className="wb-input wb-mono min-w-0"
                      value={skyModel}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSkyModel(val);
                        setSkyDialect(inferSkydiveDialect(val));
                        setSkyResult(null);
                        setProbeFailed(false);
                        setConfirmNonAdapted(false);
                      }}
                    />
                  </label>
                  {!shareWithPi ? (
                    <div className="flex flex-col gap-1 min-w-0">
                      <span className="text-[11px] font-medium text-wb-muted">{t("llm.protocolLabel")}</span>
                      <MacSelect
                        ariaLabel={t("llm.protocolLabel")}
                        value={skyProvider}
                        onValueChange={(v) => {
                          const next = v as SkydiveProviderKind;
                          const opt = SKYDIVE_PROVIDER_OPTIONS.find((o) => o.value === next);
                          setSkyProvider(next);
                          if (opt?.defaultBaseUrl) setSkyBaseUrl(opt.defaultBaseUrl);
                          setSkyResult(null);
                          setProbeFailed(false);
                        }}
                        options={SKYDIVE_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1 justify-end min-w-0">
                      <div className="h-[28px] px-2.5 rounded-[7px] bg-wb-subtle border-[0.5px] border-wb-sep text-[11.5px] text-wb-muted flex items-center truncate wb-mono">
                        {effectiveSkyBaseUrl || "—"}
                      </div>
                    </div>
                  )}
                </div>

                {!shareWithPi && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 min-w-0">
                      <span className="text-[11px] font-medium text-wb-muted">{t("llm.baseUrlLabel")}</span>
                      <input
                        type="url"
                        className="wb-input wb-mono min-w-0"
                        value={skyBaseUrl}
                        onChange={(e) => { setSkyBaseUrl(e.target.value); setSkyResult(null); setProbeFailed(false); }}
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
                        className="wb-input wb-mono"
                        placeholder={skyKeyOptional ? t("llm.apiKeyOptional") : t("llm.apiKeyPlaceholder")}
                        value={skyApiKey}
                        onChange={(e) => { setSkyApiKey(e.target.value); setSkyResult(null); setProbeFailed(false); }}
                      />
                    </label>
                  </div>
                )}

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
              <button
                type="button"
                className="wb-link-btn is-muted"
                onClick={() => dismissLlmOnboarding()}
              >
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

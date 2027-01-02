import { useCallback, useEffect, useRef } from "react";
import type { PiProviderKind, SkydiveProviderKind } from "../../lib/llmCatalog.ts";
import type { LlmListModelsResponseDTO } from "../../store/types.ts";

export interface UseSettingsModelFetchArgs {
  readonly provider: PiProviderKind;
  readonly baseUrl: string;
  readonly apiKeyDraft: string;
  readonly skydiveProvider: SkydiveProviderKind;
  readonly skydiveBaseUrl: string;
  readonly skydiveApiKeyDraft: string;
  readonly setPiModels: (models: string[]) => void;
  readonly setPiFetching: (fetching: boolean) => void;
  readonly setPiFetchFailed: (failed: boolean) => void;
  readonly setSkyModels: (models: string[]) => void;
  readonly setSkyFetching: (fetching: boolean) => void;
  readonly setSkyFetchFailed: (failed: boolean) => void;
}

export function useSettingsModelFetch({
  provider,
  baseUrl,
  apiKeyDraft,
  skydiveProvider,
  skydiveBaseUrl,
  skydiveApiKeyDraft,
  setPiModels,
  setPiFetching,
  setPiFetchFailed,
  setSkyModels,
  setSkyFetching,
  setSkyFetchFailed,
}: UseSettingsModelFetchArgs) {
  const piFetchAbortRef = useRef<AbortController | null>(null);
  const skyFetchAbortRef = useRef<AbortController | null>(null);
  const piPasteTimerRef = useRef<number | null>(null);
  const skyPasteTimerRef = useRef<number | null>(null);

  const cancelTargetFetch = useCallback(
    (target: "pi" | "skydive") => {
      const abortRef = target === "pi" ? piFetchAbortRef : skyFetchAbortRef;
      const timerRef = target === "pi" ? piPasteTimerRef : skyPasteTimerRef;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (target === "pi") setPiFetching(false);
      else setSkyFetching(false);
    },
    [setPiFetching, setSkyFetching],
  );

  useEffect(
    () => () => {
      if (piPasteTimerRef.current !== null) window.clearTimeout(piPasteTimerRef.current);
      if (skyPasteTimerRef.current !== null) window.clearTimeout(skyPasteTimerRef.current);
      piFetchAbortRef.current?.abort();
      skyFetchAbortRef.current?.abort();
    },
    [],
  );

  const fetchModelsFor = async (target: "pi" | "skydive") => {
    const isPi = target === "pi";
    const prov = isPi ? provider : skydiveProvider;
    const url = (isPi ? baseUrl : skydiveBaseUrl).trim();
    const key = (isPi ? apiKeyDraft : skydiveApiKeyDraft).trim();
    const abortRef = isPi ? piFetchAbortRef : skyFetchAbortRef;
    const setModels = isPi ? setPiModels : setSkyModels;
    const setFetching = isPi ? setPiFetching : setSkyFetching;
    const setFetchFailed = isPi ? setPiFetchFailed : setSkyFetchFailed;
    if (!url) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setFetching(true);
    setFetchFailed(false);
    try {
      const response = await fetch("/api/v1/settings/list-models", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, provider: prov, baseUrl: url, ...(key ? { apiKey: key } : {}) }),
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
      setModels(response.ok && parsed?.ok ? models : []);
      setFetchFailed(!response.ok || !parsed?.ok || models.length === 0);
    } catch (err) {
      if (controller.signal.aborted || abortRef.current !== controller || (err instanceof Error && err.name === "AbortError")) return;
      setModels([]);
      setFetchFailed(true);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setFetching(false);
      }
    }
  };

  const schedulePasteFetch = (target: "pi" | "skydive") => {
    const timerRef = target === "pi" ? piPasteTimerRef : skyPasteTimerRef;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void fetchModelsFor(target);
    }, 50);
  };

  return { cancelTargetFetch, fetchModelsFor, schedulePasteFetch };
}

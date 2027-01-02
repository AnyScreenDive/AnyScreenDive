import {
  Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ErrorInfo, type ReactNode,
} from "react";
import { inferPlatformHint } from "./components/aguiNormalizer";
import { ChatThread } from "./components/ChatThread";
import { advanceThinkingTimer, maxOptionalMs, type ThinkingTimerState } from "./components/ThinkingDrawer";
import { extractChatRunHint, isSameChatRunHint, type ChatRunHint } from "../components/diveHudState";
import { chatPick, useChatLang } from "./lib/chatI18n";
import { isCompactionMessage } from "./lib/contextUsage";
import {
  ChatStore, CoreWSTransport, createWebShellCapabilities, detectStandaloneHostConfig,
  HostTransportProvider,
  type HostKind, type HostShellCapabilities, type HostTransport,
} from "./transport";
import type { DeviceItemDTO } from "../store/types";
import {
  INITIAL_STATE, registerActiveChatDispatcher,
  type FillSignal, type PlatformKind, type RunStatusListener, type SwiftChatState, type SwiftStreamDelta,
} from "./types";

export const LONG_TASK_THRESHOLD_MS = 50;
const PERF_REPORT_INTERVAL_MS = 30_000;

export class ChatErrorBoundary extends Component<
  { resetKey: number; transport: HostTransport; children: ReactNode },
  { errorMessage: string | null }
> {
  state = { errorMessage: null as string | null };
  static getDerivedStateFromError(error: unknown) {
    return { errorMessage: error instanceof Error ? error.message : String(error || chatPick("Unknown render error", "未知渲染异常")) };
  }
  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const message = error instanceof Error ? error.message : String(error || chatPick("Unknown render error", "未知渲染异常"));
    console.error("[chat-ui] React render error:", message, info.componentStack);
    this.props.transport.dispatch({
      type: "jsError",
      message,
      stack: info.componentStack || (error instanceof Error ? error.stack : undefined),
    });
    this.props.transport.shell.notify("error", chatPick(`Chat UI render error: ${message}`, `对话界面渲染异常：${message}`));
  }
  componentDidUpdate(prevProps: { resetKey: number }): void {
    if (this.state.errorMessage && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ errorMessage: null });
    }
  }
  render(): ReactNode {
    if (!this.state.errorMessage) return this.props.children;
    return (
      <div className="error-boundary-stage flex items-center justify-center w-full h-full p-6" role="alert">
        <div className="error-boundary-card w-full max-w-[420px] px-[18px] py-4 rounded-[13px] border border-(--red-border) bg-chat-card shadow-(--shadow-card) flex flex-col gap-2.5">
          <div className="text-[14px] font-semibold text-chat-red">{chatPick("Chat interface failed to render", "对话界面遇到渲染异常")}</div>
          <div className="font-chat-mono text-[11.5px] leading-normal text-chat-secondary px-2.5 py-2 rounded-lg border border-chat-border bg-chat-surface break-words select-text">
            {this.state.errorMessage}
          </div>
          <div className="flex justify-end">
            <button
              type="button" className="primary-btn"
              onClick={() => { this.setState({ errorMessage: null }); this.props.transport.dispatch({ type: "ready" }); }}
            >{chatPick("Reload state", "重新加载状态")}</button>
          </div>
        </div>
      </div>
    );
  }
}

export interface ChatWorkbenchViewProps {
  serial: string;
  pluginId?: string;
  deviceId?: string;
  sessionId?: string | null;
  transport?: HostTransport;
  capabilities?: Partial<HostShellCapabilities> | HostShellCapabilities;
  theme?: "light" | "dark";
  hostKind?: HostKind;
  baseUrl?: string;
  platform?: PlatformKind;
  deviceKind?: "mobile" | "browser" | "desktop";
  deviceLabel?: string;
  standalone?: boolean;
  className?: string;
  onSessionChange?: (sessionId: string | null) => void;
  onRunStatusChange?: RunStatusListener;
  onRunHintChange?: (hint: ChatRunHint) => void;
  onOpenReport?: (runId: string) => void;
  stopGenerationRef?: import("react").RefObject<(() => void) | null>;
  skillInsertToken?: { readonly id: number; readonly text: string } | null;
}

export interface ChatAppProps {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly device: DeviceItemDTO;
  readonly sessionId?: string | null;
  readonly onSessionChange?: (sessionId: string | null) => void;
  readonly onRunStatusChange?: RunStatusListener;
  readonly onRunHintChange?: (hint: ChatRunHint) => void;
  readonly onOpenReport?: (runId: string) => void;
  readonly stopGenerationRef?: import("react").RefObject<(() => void) | null>;
  readonly skillInsertToken?: { readonly id: number; readonly text: string } | null;
  readonly className?: string;
}

const SHELL_KEYS = [
  "openExternal", "revealInFinder", "copyText", "pickImage", "notify",
  "openReport", "openURL", "openSettings", "exportTranscript", "toast",
] as const;
const isFullShell = (c?: Partial<HostShellCapabilities>): c is HostShellCapabilities =>
  Boolean(c && SHELL_KEYS.every((k) => typeof c[k] === "function"));

export function ChatWorkbenchView({
  serial, pluginId, deviceId, sessionId, transport: externalTransport, capabilities, theme, hostKind, baseUrl,
  platform: propPlatform, deviceKind: propDeviceKind, deviceLabel: propDeviceLabel,
  standalone = false, className, onSessionChange, onRunStatusChange, onRunHintChange, onOpenReport, stopGenerationRef, skillInsertToken,
}: ChatWorkbenchViewProps) {
  useChatLang();
  const resolvedHostKind: HostKind = externalTransport?.hostKind ?? hostKind ?? "web-workbench";
  const inferredPlatform = useMemo(
    () => inferPlatformHint({ platform: propPlatform, deviceKind: propDeviceKind, serial }),
    [propPlatform, propDeviceKind, serial],
  );
  const inferredDeviceKind =
    propDeviceKind ?? (inferredPlatform === "web" ? "browser" : inferredPlatform === "desktop" ? "desktop" : undefined);
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;
  const onRunStatusChangeRef = useRef(onRunStatusChange);
  onRunStatusChangeRef.current = onRunStatusChange;
  const onRunHintChangeRef = useRef(onRunHintChange);
  onRunHintChangeRef.current = onRunHintChange;
  const lastRunHintRef = useRef<ChatRunHint | null>(null);
  const onOpenReportRef = useRef(onOpenReport);
  onOpenReportRef.current = onOpenReport;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const inferredPlatformRef = useRef(inferredPlatform);
  inferredPlatformRef.current = inferredPlatform;
  const propDeviceLabelRef = useRef(propDeviceLabel);
  propDeviceLabelRef.current = propDeviceLabel;
  const fullCapabilities = isFullShell(capabilities) ? capabilities : null;
  const hasReportHandler = Boolean(onOpenReport || capabilities?.openReport);
  const partialCapabilitiesRef = useRef(capabilities);
  partialCapabilitiesRef.current = capabilities;

  const seededInitialState = useMemo<SwiftChatState>(() => ({
    ...INITIAL_STATE,
    ...(inferredPlatform ? { platform: inferredPlatform } : {}),
    ...(inferredDeviceKind ? { deviceKind: inferredDeviceKind } : {}),
    ...(propDeviceLabel ? { deviceLabel: propDeviceLabel } : {}),
    ...(sessionIdRef.current !== undefined ? { activeSessionId: sessionIdRef.current } : {}),
  }), [inferredPlatform, inferredDeviceKind, propDeviceLabel]);
  const seededInitialStateRef = useRef(seededInitialState);
  seededInitialStateRef.current = seededInitialState;

  const resolvedShell = useMemo<HostShellCapabilities>(
    () =>
      fullCapabilities ??
      createWebShellCapabilities({
        ...partialCapabilitiesRef.current,
        ...(hasReportHandler ? {
          openReport: (req) => {
            if (onOpenReportRef.current) onOpenReportRef.current(req.runId);
            else partialCapabilitiesRef.current?.openReport?.(req);
          },
        } : {}),
      }),
    [fullCapabilities, hasReportHandler],
  );
  const ownedTransport = useMemo<CoreWSTransport | null>(
    () =>
      externalTransport
        ? null
        : new CoreWSTransport({
            serial,
            pluginId,
            deviceId,
            sessionId: sessionIdRef.current,
            platform: inferredPlatformRef.current ?? undefined,
            deviceLabel: propDeviceLabelRef.current ?? undefined,
            baseUrl,
            hostKind: resolvedHostKind,
            shell: resolvedShell,
            onSessionChange: (id) => onSessionChangeRef.current?.(id),
            onRunStatusChange: (status, info) => onRunStatusChangeRef.current?.(status, info),
          }),
    [externalTransport, serial, pluginId, deviceId, baseUrl, resolvedHostKind, resolvedShell],
  );
  const activeTransport: HostTransport = externalTransport ?? ownedTransport!;
  const stopGeneration = useCallback(() => activeTransport.dispatch({ type: "stop" }), [activeTransport]);
  useEffect(() => {
    if (!stopGenerationRef) return;
    stopGenerationRef.current = stopGeneration;
    return () => { stopGenerationRef.current = null; };
  }, [stopGeneration, stopGenerationRef]);
  const storeRef = useRef<ChatStore | null>(null);
  if (!storeRef.current) storeRef.current = new ChatStore(seededInitialState);
  const store = storeRef.current;

  const { state, epoch: stateEpoch, hydrated: isHydrated } = useSyncExternalStore(
    store.subscribe, store.getSnapshot, store.getSnapshot,
  );
  const [thinkingTimer, setThinkingTimer] = useState<ThinkingTimerState | null>(null);
  const [composerInsertSignal, setComposerInsertSignal] = useState<FillSignal | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const effectiveTheme: "light" | "dark" | undefined = theme;

  const lastMessage = state.messages[state.messages.length - 1] ?? null;
  const isTurnRunning = Boolean(state.isRunning || state.isCheckingPrompt);
  const isThinkingActive = state.activeTurnPhase === "thinking" || (Boolean(state.isRunning) && lastMessage?.turnPhase === "thinking");
  const activeTurnStartedAtMs = state.activeTurnStartedAtMs ?? null;
  const sessionPrefix = state.activeSessionId ?? "";
  const pendingThinkingKey = `${sessionPrefix}:__pending__`;
  const anchorMsgId = lastMessage && lastMessage.role !== "user" && !isCompactionMessage(lastMessage) ? lastMessage.id : "__pending__";
  const thinkingAnchorKey = `${sessionPrefix}:${anchorMsgId}`;
  const thinkingBaselineMs = maxOptionalMs(lastMessage?.thinkingDurationMs, state.activeThinkingDurationMs);

  useEffect(() => {
    setThinkingTimer((prev) => advanceThinkingTimer(prev, {
      key: thinkingAnchorKey, pendingKey: pendingThinkingKey, isTurnRunning,
      isThinking: isThinkingActive, baselineDurationMs: thinkingBaselineMs, nowMs: Date.now(),
      ...(isThinkingActive && activeTurnStartedAtMs !== null ? { externalStartedAtMs: activeTurnStartedAtMs } : {}),
    }));
  }, [isTurnRunning, isThinkingActive, pendingThinkingKey, thinkingAnchorKey, thinkingBaselineMs, activeTurnStartedAtMs]);

  const thinkingMatches = thinkingTimer !== null && (
    thinkingTimer.key === thinkingAnchorKey ||
    (thinkingTimer.key === pendingThinkingKey && thinkingAnchorKey !== pendingThinkingKey)
  );
  const runHint = useMemo(
    () => extractChatRunHint(state, inferredDeviceKind, thinkingMatches ? thinkingTimer.startedAtMs : null),
    [state, inferredDeviceKind, thinkingMatches, thinkingTimer?.startedAtMs],
  );
  useEffect(() => {
    if (isSameChatRunHint(lastRunHintRef.current, runHint)) return;
    lastRunHintRef.current = runHint;
    onRunHintChangeRef.current?.(runHint);
  }, [runHint]);
  const liveThinkingFloorMs = isTurnRunning || isThinkingActive
    ? thinkingMatches
      ? maxOptionalMs(
          thinkingTimer.accumulatedMs,
          thinkingTimer.startedAtMs !== null ? Math.max(0, Date.now() - thinkingTimer.startedAtMs) : null,
          thinkingBaselineMs,
        )
      : thinkingBaselineMs
    : null;

  useEffect(() => {
    if (!standalone || typeof document === "undefined") return;
    Object.assign(document.documentElement.dataset, { theme: effectiveTheme, host: resolvedHostKind, chatStandalone: "true" });
  }, [standalone, effectiveTheme, resolvedHostKind]);

  useEffect(() => {
    store.reset(seededInitialStateRef.current);
    registerActiveChatDispatcher((action) => activeTransport.dispatch(action));
    const applyState = (next: SwiftChatState) => {
      if (standalone && typeof document !== "undefined" && next && "isDark" in next && !themeRef.current) {
        document.documentElement.dataset.theme = next.isDark ? "dark" : "light";
      }
      store.receiveState(next);
    };
    const pushInsert = (text: string) => setComposerInsertSignal((p) => ({ text, mode: "insert", nonce: (p?.nonce ?? 0) + 1 }));
    const unsubState = activeTransport.subscribeState(applyState);
    const unsubDelta = activeTransport.subscribeDelta((d: SwiftStreamDelta) => store.receiveDelta(d));
    const unsubInsert = activeTransport.subscribeComposerInsert((t: string) => { if (typeof t === "string" && t.trim()) pushInsert(t); });
    activeTransport.connect();
    activeTransport.dispatch({ type: "ready" });
    return () => {
      unsubState();
      unsubDelta();
      unsubInsert();
      registerActiveChatDispatcher(null);
      ownedTransport?.disconnect();
      store.flushPendingDeltas();
    };
  }, [activeTransport, ownedTransport, store, standalone]);

  const prevSessionIdPropRef = useRef<string | null | undefined>(sessionId);
  useEffect(() => {
    if (!ownedTransport) return;
    if (prevSessionIdPropRef.current === sessionId) return;
    prevSessionIdPropRef.current = sessionId;
    if (sessionId !== undefined && sessionId !== ownedTransport.activeSessionId) {
      ownedTransport.loadSession(sessionId);
    }
  }, [ownedTransport, sessionId]);

  const lastSkillTokenIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!skillInsertToken || !skillInsertToken.text.trim()) return;
    if (lastSkillTokenIdRef.current === skillInsertToken.id) return;
    lastSkillTokenIdRef.current = skillInsertToken.id;
    setComposerInsertSignal((p) => ({ text: skillInsertToken.text, mode: "insert", nonce: (p?.nonce ?? 0) + 1 }));
  }, [skillInsertToken]);

  useEffect(() => {
    if (typeof PerformanceObserver === "undefined" || typeof window === "undefined") return;
    let samples: number[] = [];
    let lastReportAt = 0;
    const timer = window.setInterval(() => {
      if (samples.length === 0 || Date.now() - lastReportAt < PERF_REPORT_INTERVAL_MS) return;
      lastReportAt = Date.now();
      const sorted = samples.slice().sort((a, b) => a - b);
      samples = [];
      activeTransport.dispatch({
        type: "perfSample", kind: "webview_longtask", maxLagMs: sorted[sorted.length - 1],
        p95LagMs: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? sorted[sorted.length - 1],
        lagCount: sorted.length,
        messageCount: document.querySelectorAll(".msg-user-wrap, .msg-assistant-wrap, .assistant-turn").length,
        runCardCount: document.querySelectorAll(".run-card").length, isComposing: false, screenScale: window.devicePixelRatio || 1,
      });
    }, PERF_REPORT_INTERVAL_MS);
    let observer: PerformanceObserver | null = null;
    try {
      observer = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.duration >= LONG_TASK_THRESHOLD_MS) {
            samples.push(Math.round(e.duration));
            if (samples.length > 60) samples.shift();
          }
        }
      });
      observer.observe({ type: "longtask", buffered: true });
    } catch { observer = null; }
    return () => { window.clearInterval(timer); observer?.disconnect(); };
  }, [activeTransport]);

  useEffect(() => {
    if (!standalone || typeof window === "undefined") return;
    const onError = (ev: ErrorEvent) => {
      const message = ev.message || (ev.error instanceof Error ? ev.error.message : chatPick("Unknown script error", "未知脚本异常"));
      activeTransport.dispatch({
        type: "jsError", message, source: ev.filename || undefined, line: ev.lineno || undefined,
        stack: ev.error instanceof Error ? ev.error.stack : undefined,
      });
      activeTransport.shell.notify("error", chatPick(`Script error: ${message}`, `界面脚本异常：${message}`));
    };
    const onReject = (ev: PromiseRejectionEvent) => activeTransport.dispatch({
      type: "jsError",
      message: `UnhandledRejection: ${ev.reason instanceof Error ? ev.reason.message : String(ev.reason ?? chatPick("Unknown async error", "未知异步异常"))}`,
      stack: ev.reason instanceof Error ? ev.reason.stack : undefined,
    });
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onReject);
    return () => { window.removeEventListener("error", onError); window.removeEventListener("unhandledrejection", onReject); };
  }, [standalone, activeTransport]);

  const handleConsumeInsertSignal = useCallback(
    (nonce: number) => setComposerInsertSignal((p) => (p?.nonce === nonce ? null : p)), [],
  );

  return (
    <div
      className={className ? `chat-root ${className}` : "chat-root"}
      data-theme={effectiveTheme} data-host={resolvedHostKind} data-hydrated={isHydrated ? "true" : "false"}
    >
      <HostTransportProvider transport={activeTransport}>
        <ChatErrorBoundary resetKey={stateEpoch} transport={activeTransport}>
          <ChatThread
            state={state} isHydrated={isHydrated} initialPlatform={inferredPlatform} deviceKind={inferredDeviceKind} initialDeviceLabel={propDeviceLabel}
            thinkingStartedAtMs={thinkingMatches ? thinkingTimer.startedAtMs : null} thinkingFloorMs={liveThinkingFloorMs}
            insertSignal={composerInsertSignal} onConsumeInsertSignal={handleConsumeInsertSignal}
          />
        </ChatErrorBoundary>
      </HostTransportProvider>
    </div>
  );
}

export function ChatApp({
  pluginId,
  deviceId,
  device,
  sessionId,
  onSessionChange,
  onRunStatusChange,
  onRunHintChange,
  onOpenReport,
  stopGenerationRef,
  skillInsertToken,
  className,
}: ChatAppProps) {
  const platform = device.platform === "web" || device.platform === "ios" || device.platform === "harmony" || device.platform === "desktop"
    ? device.platform
    : "android";
  return (
    <ChatWorkbenchView
      serial={`${pluginId}/${deviceId}`}
      pluginId={pluginId}
      deviceId={deviceId}
      sessionId={sessionId}
      platform={platform}
      deviceKind={platform === "web" ? "browser" : platform === "desktop" ? "desktop" : "mobile"}
      deviceLabel={device.name}
      className={className}
      onSessionChange={onSessionChange}
      onRunStatusChange={onRunStatusChange}
      onRunHintChange={onRunHintChange}
      onOpenReport={onOpenReport}
      stopGenerationRef={stopGenerationRef}
      skillInsertToken={skillInsertToken}
    />
  );
}

export function App() {
  const config = useMemo(() => detectStandaloneHostConfig(), []);
  return <ChatWorkbenchView {...config} standalone />;
}

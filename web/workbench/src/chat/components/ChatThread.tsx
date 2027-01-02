import {
  AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime,
  type AppendMessage, type ThreadMessageLike,
} from "@assistant-ui/react";
import { ArrowDown, Bug, Camera, Layers, Monitor, Play, User } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useWorkbenchExtension } from "../../extensions/context.tsx";
import { normalizeStarterPromptItems } from "../../extensions/types.ts";
import { canUseLlm } from "../../store/llmProvider.ts";
import { useWorkbenchStore } from "../../store/workbenchStore.ts";
import { useChatLang } from "../lib/chatI18n";
import { isCompactionMessage, resolveEffectiveContextWindowState } from "../lib/contextUsage";
import { isRunCardActive } from "../lib/processSummary";
import { formatCompilingHeadline } from "../lib/runCardFormatters";
import { getPlatformStarterPrompts } from "../lib/starterPrompts";
import { formatElapsedSec, useLiveElapsedSec } from "../lib/timeFormat";
import { formatTranscriptMarkdown } from "../lib/transcriptExport";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import {
  type ChatImageAttachment, type FillSignal, type PlatformKind,
  type StarterPromptCard, type SwiftChatMessage, type SwiftChatState, type SwiftRunCard, type TurnPhase,
} from "../types";
import {
  formatDurationMs, formatPhaseLabel, inferPlatformHint,
  normalizePlatform, platformDisplayName, summarizeSessionCost,
} from "./aguiNormalizer";
import { AskUserCard } from "./AskUserCard";
import { AssistantMessageRow, CompactionDividerRow } from "./AssistantMessageRow";
import { ChatComposer } from "./ChatComposer";
import { FollowUpQueueBar } from "./FollowUpQueueBar";
import { maxOptionalMs, useLiveThinkingDurationMs } from "./ThinkingDrawer";
import { UserPromptCard } from "./UserPromptCard";

const STARTER_ICONS: Record<StarterPromptCard["icon"], typeof Camera> = {
  inspect: Camera, play: Play, bug: Bug, account: User, layers: Layers,
};

function emptyStateCopy(platform: PlatformKind, isUsb: boolean, isVm: boolean, pick: (en: string, zh: string) => string): string {
  const usbPlatform = platform === "harmony" ? "HarmonyOS" : platform === "ios" ? "iOS" : "Android";
  if (isUsb && platform !== "web" && platform !== "desktop") {
    return pick(
      `USB-connected ${usbPlatform} device. Stop active tasks before manual input. Sessions can be exported from Sessions.`,
      `USB 连接的 ${usbPlatform} 设备。手动操作前请停止任务。临时对话可在「会话」中导出`,
    );
  }
  if (platform === "web") {
    return pick(
      "Uses the active browser page and session on the left. Verify the target URL before sending.",
      "使用左侧浏览器的页面和登录态，发送前请核对目标",
    );
  }
  if (platform === "desktop") {
    return pick(
      "Runs on the remote desktop stream. Click the screen at any time to take over.",
      "在左侧远程桌面执行，可随时点击画面接管",
    );
  }
  if (isVm) {
    return pick(
      `Runs on local ${usbPlatform} VM. Recordings can be reviewed after completion.`,
      `在本地 ${usbPlatform} 虚拟机执行，结束后可回放核验`,
    );
  }
  return pick(
    `Runs on ${platformDisplayName(platform)}. Click the screen at any time to take over.`,
    `在 ${platformDisplayName(platform)}执行，可随时点击左侧画面接管`,
  );
}

function formatDeviceBadgeText(raw: string | null | undefined, platform: PlatformKind): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return platformDisplayName(platform);
  const cleaned = trimmed
    .replace(/\s*\((?:[a-z0-9._-]+|\[[0-9a-f:]+\]):\d+\)/gi, "")
    .replace(/^(?:\s*[·•]\s*|\s*-\s+)|(?:\s*[·•]\s*|\s+-\s*)$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned || /^(?:[a-z0-9._-]+|\[[0-9a-f:]+\]):\d+$/i.test(cleaned)) return platformDisplayName(platform);
  return cleaned;
}

function isRunCardLiveOrReviewing(card?: SwiftRunCard | null, isTurnActive = false): boolean {
  if (!card) return false;
  if (isRunCardActive(card)) return true;
  if (card.strongReview?.status === "reviewing") return true;
  const piStatus = (card.piReview as { status?: string } | null | undefined)?.status;
  if (piStatus === "pending" || piStatus === "reviewing") return true;
  return isTurnActive && Boolean(card.isTerminal) && card.status !== "passed" && !card.piReview;
}

function hasInlineLiveStatus(msg: SwiftChatMessage | null | undefined, isBusy: boolean, activeTurnPhase?: TurnPhase | null): boolean {
  if (!msg || activeTurnPhase === "error") return false;
  if (isRunCardLiveOrReviewing(msg.runCard, isBusy && msg.role === "assistantRun")) return true;
  const toolCalls = msg.toolCalls ?? [];
  if (toolCalls.some((t) => isRunCardLiveOrReviewing(t.runCard, isBusy && msg.role === "assistantTurn"))) return true;
  if (!isBusy) return false;
  const effectivePhase = msg.turnPhase ?? activeTurnPhase ?? null;
  if (msg.role === "assistantTurn") {
    if (effectivePhase === "thinking") return true;
    if (toolCalls.some((t) => t.status === "running")) return true;
  }
  if ((effectivePhase === "streaming" || activeTurnPhase === "streaming") && msg.role !== "caseCheckRejected" && msg.role !== "assistantRun" && msg.text.trim().length > 0) {
    return true;
  }
  return false;
}

function shouldShowPostRunSummaryHint(
  msg: SwiftChatMessage | null | undefined,
  isBusy: boolean,
  activeTurnPhase?: TurnPhase | null,
): boolean {
  if (!isBusy || !msg || activeTurnPhase === "error" || msg.text.trim().length > 0) return false;
  const toolCalls = msg.toolCalls ?? [];
  const latestCard = [...toolCalls].reverse().find((t) => t.runCard)?.runCard ?? msg.runCard ?? null;
  if (!latestCard || !latestCard.isTerminal || latestCard.piReview || isRunCardActive(latestCard)) return false;
  if (latestCard.strongReview?.status === "reviewing") return false;
  return !toolCalls.some((t) => t.status === "running" && t.runCard?.runId !== latestCard.runId);
}

function ApiKeyPromptCard() {
  const { shell } = useHostTransport();
  const { pick } = useChatLang();
  return (
    <div className="w-full min-w-0 overflow-hidden bg-(--warn-bg) border border-(--warn-border) rounded-[11px] px-[13px] py-2.5 flex flex-col gap-2" role="status">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0 w-full">
        <span className="flex-1 basis-[200px] min-w-0 text-[12px] font-semibold leading-[1.45] text-(--warn-fg) text-left break-words">
          {pick(
            "Configure an LLM provider API key and base URL in Settings before starting a run.",
            "请先在设置中配置 LLM API Key 和 Base URL，再开始执行。",
          )}
        </span>
        <div className="inline-flex items-center gap-2 shrink-0 ml-auto">
          <button type="button" className="primary-btn" onClick={() => shell.openSettings()}>{pick("Open Settings", "打开设置")}</button>
        </div>
      </div>
    </div>
  );
}

function findActiveCompilingCard(messages: SwiftChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    for (let j = (m.toolCalls?.length ?? 0) - 1; j >= 0; j--) {
      const c = m.toolCalls?.[j]?.runCard;
      if (c && !c.isTerminal && c.status === "compiling") return c;
    }
    if (m.runCard && !m.runCard.isTerminal && m.runCard.status === "compiling") return m.runCard;
  }
  return null;
}

function LivePhaseBar(p: {
  isBusy: boolean; phase?: TurnPhase | null; harnessStatus?: string | null;
  thinkingDurationMs?: number | null; thinkingStartedAtMs?: number | null;
  compilingLabel?: string | null; busyStartedAtMs?: number | null;
}) {
  const isThink = p.isBusy && p.phase === "thinking" && !p.compilingLabel;
  const liveSec = useLiveElapsedSec(p.isBusy && !isThink, p.busyStartedAtMs);
  const liveThinkMs = useLiveThinkingDurationMs(isThink, p.thinkingDurationMs, p.thinkingStartedAtMs);
  const label = formatPhaseLabel(p.isBusy ? (p.phase ?? null) : null, p.compilingLabel?.trim() || p.harnessStatus);
  if (!label) return null;
  const dur = isThink
    ? (liveThinkMs >= 100 ? formatDurationMs(liveThinkMs) : null)
    : (liveSec !== null && liveSec >= 1 ? formatElapsedSec(liveSec) : null);
  const isErr = p.phase === "error";
  return (
    <div className="w-full flex justify-start">
      <div className={cx("harness-status-pill", p.phase && `phase-${p.phase}`, isErr && "is-error")} role="status" aria-live="polite">
        {isErr ? <span className="w-[6.5px] h-[6.5px] rounded-full bg-chat-red shrink-0" aria-hidden="true" /> : <span className="mini-spinner mini-spinner-sm" aria-hidden="true" />}
        <span className="truncate">{label}</span>
        {dur && <span className="text-[11px] text-chat-tertiary pl-0.5 harness-status-elapsed tabular">{dur}</span>}
      </div>
    </div>
  );
}

function summarizeRunCardDelta(c?: SwiftRunCard | null): string {
  if (!c) return "";
  const st = Array.isArray(c.stages) ? c.stages : [];
  const tk = Array.isArray(c.ticks) ? c.ticks : [];
  const ss = Array.isArray(c.setupSteps) ? c.setupSteps : [];
  const prog = st.reduce((a, s) => a + (s.execDone ? 1 : 0) + (s.auditPassed === true ? 2 : s.auditPassed === false ? 3 : 0) + (s.keyPoints?.length ?? 0), 0);
  const sub = c.activeSegment
    ? `seg:${c.activeSegment.segmentIndex}:${c.activeSegment.status}:${c.activeSegment.stages?.length ?? 0}:${c.activeSegment.stagesPassed}:${c.activeSegment.ticks?.length ?? 0}`
    : c.activeRetry
      ? `ret:${c.activeRetry.retryRunId}:${c.activeRetry.status}:${c.activeRetry.stages?.length ?? 0}:${c.activeRetry.stagesPassed}:${c.activeRetry.ticks?.length ?? 0}`
      : "";
  return [
    c.runId, c.status, c.isTerminal ? 1 : 0, c.stagesPassed, c.totalStages, st.length, prog,
    tk.length, tk[tk.length - 1]?.tick ?? "", ss.length, ss.filter((x) => x.status !== "running").length,
    c.segments?.length ?? 0, c.piReview?.stages?.length ?? 0, c.strongReview?.items?.length ?? 0, c.compilingRepairRound ?? 0, sub,
  ].join(",");
}

export function buildThreadScrollSignal(messages: SwiftChatMessage[], pendingQuestionId?: string | null): string {
  const last = messages[messages.length - 1];
  const ask = pendingQuestionId ? `:ask:${pendingQuestionId}` : "";
  if (!last) return `0${ask}`;
  const tcs = Array.isArray(last.toolCalls) ? last.toolCalls : [];
  const ltc = tcs[tcs.length - 1];
  const runs = [
    ...(last.runCard ? [summarizeRunCardDelta(last.runCard)] : []),
    ...tcs.filter((t) => t.runCard).map((t) => `${t.id}:${t.status}:${summarizeRunCardDelta(t.runCard)}`),
  ];
  const tcSig = ltc ? `${ltc.id}:${ltc.status}:${ltc.liveTailLines?.length ?? 0}:${ltc.liveTailLines?.[ltc.liveTailLines.length - 1] ?? ""}:${ltc.progressText?.length ?? 0}` : "";
  return `${messages.length}:${last.id}:${(last.text ?? "").length}:${last.thinkingText?.length ?? 0}:${tcs.length}:${tcSig}:${last.aguiSurfaces?.length ?? 0}:${runs.join("|")}${ask}`;
}

const INTERACTIVE_SCROLL_TARGET_SELECTOR = 'button, a, input, textarea, select, [role="button"]';

export function isInteractiveScrollTarget(target: EventTarget | null): boolean {
  return Boolean(
    target &&
      typeof target === "object" &&
      "closest" in target &&
      typeof (target as Element).closest === "function" &&
      (target as Element).closest(INTERACTIVE_SCROLL_TARGET_SELECTOR),
  );
}

function ActiveChatStage(p: {
  state: SwiftChatState; deviceKind: "mobile" | "browser" | "desktop"; readOnly: boolean; showAuthBanner: boolean; authBanner: ReactNode; composerFooterNote?: string; msgMap: Map<string, SwiftChatMessage>;
  precedingUserPromptById: Map<string, string>; latestAssistantId: string | null;
  suppressedRunIdsByMsgId: Map<string, ReadonlySet<string>>;
  latestRunTarget: { messageId: string; runId: string } | null;
  thinkingStartedAtMs?: number | null; thinkingFloorMs?: number | null;
  summarizeCostFn: typeof summarizeSessionCost;
  composer: ReactNode; onEditInComposer: (text: string) => void;
}) {
  const { state, readOnly } = p;
  const { pick } = useChatLang();
  const transport = useHostTransport();
  const vpRef = useRef<HTMLDivElement | null>(null);
  const colRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const progRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const scrollUnlockRef = useRef<(() => void) | null>(null);
  const [away, setAway] = useState(false);
  const isBusy = !readOnly && (state.isRunning || state.isCheckingPrompt);
  useEffect(() => () => { scrollUnlockRef.current?.(); }, []);
  const snap = useCallback((el: HTMLDivElement) => {
    scrollUnlockRef.current?.();
    progRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    requestAnimationFrame(() => { progRef.current = false; });
  }, []);
  const interruptAutoScroll = useCallback((el: HTMLDivElement, detachIfScrollable = false) => {
    const hadSmooth = scrollUnlockRef.current !== null;
    if (hadSmooth) {
      scrollUnlockRef.current?.();
      el.scrollTo({ top: el.scrollTop, behavior: "auto" });
    }
    progRef.current = false;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const dist = maxScroll - el.scrollTop;
    if (maxScroll > 28 && (detachIfScrollable || dist > 28)) {
      stickRef.current = false;
      setAway(true);
    }
  }, []);
  const handleScrollToBottom = useCallback(() => {
    const el = vpRef.current;
    if (!el) return;
    scrollUnlockRef.current?.();
    stickRef.current = true;
    setAway(false);
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      snap(el);
      return;
    }
    progRef.current = true;
    const unlock = () => {
      window.clearTimeout(timer);
      el.removeEventListener("scrollend", unlock);
      if (scrollUnlockRef.current === unlock) scrollUnlockRef.current = null;
      progRef.current = false;
    };
    const timer = window.setTimeout(unlock, 500);
    scrollUnlockRef.current = unlock;
    el.addEventListener("scrollend", unlock, { once: true });
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [snap]);
  const onScroll = useCallback(() => {
    const el = vpRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const scrolledUp = top < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = top;
    if (progRef.current) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const dist = maxScroll - top;
    const at = maxScroll <= 28 || (dist <= 28 && !scrolledUp);
    if (scrolledUp && maxScroll > 28 && dist > 28) {
      stickRef.current = false;
      setAway(true);
      return;
    }
    stickRef.current = at;
    setAway((v) => (v === !at ? v : !at));
  }, []);

  const msgs = Array.isArray(state.messages) ? state.messages : [];
  const latestMsg = p.latestAssistantId ? p.msgMap.get(p.latestAssistantId) : null;
  const effThinkMs = maxOptionalMs(state.activeThinkingDurationMs, latestMsg?.thinkingDurationMs, p.thinkingFloorMs);
  const hasInlineStatus = hasInlineLiveStatus(latestMsg, isBusy, state.activeTurnPhase);
  const showPostRunSummary = !readOnly && !state.isCheckingPrompt && !state.pendingQuestion && shouldShowPostRunSummaryHint(latestMsg, isBusy, state.activeTurnPhase);
  const compiling = useMemo(() => findActiveCompilingCard(msgs), [msgs]);
  const cost = useMemo(
    () => p.summarizeCostFn(msgs, state.piModel, state.strongModel),
    [p.summarizeCostFn, msgs, state.piModel, state.strongModel],
  );
  const compLabel = compiling
    ? formatCompilingHeadline(
      compiling.compilingMessage,
      (compiling.compilingRepairRound ?? 0) > 0
        ? pick(
            `Repairing plan (${compiling.compilingRepairRound}/${compiling.compilingMaxRepairRounds ?? 5})…`,
            `自修复拆解 (${compiling.compilingRepairRound}/${compiling.compilingMaxRepairRounds ?? 5})…`,
          )
        : pick("Planning task steps…", "正在拆解任务步骤…"),
    )
    : null;
  const scrollSignal = buildThreadScrollSignal(msgs, state.pendingQuestion?.requestId ?? null);

  useEffect(() => {
    stickRef.current = !readOnly;
    setAway(false);
    const el = vpRef.current;
    if (!el) return;
    const r = requestAnimationFrame(() => {
      if (readOnly) {
        el.scrollTop = 0;
        lastScrollTopRef.current = 0;
      } else {
        snap(el);
      }
    });
    return () => cancelAnimationFrame(r);
  }, [state.activeSessionId, readOnly, snap]);
  useEffect(() => {
    const vp = vpRef.current;
    if (!vp || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => (stickRef.current ? snap(vp) : onScroll()));
    ro.observe(vp);
    if (colRef.current) ro.observe(colRef.current);
    return () => ro.disconnect();
  }, [onScroll, snap]);
  useEffect(() => {
    if (!stickRef.current || !vpRef.current) return;
    const el = vpRef.current;
    const r = requestAnimationFrame(() => { if (stickRef.current) snap(el); });
    return () => cancelAnimationFrame(r);
  }, [scrollSignal, snap]);
  const handleRetry = useCallback((messageId: string, prompt?: string) => transport.dispatch({ type: "retryTurn", messageId, prompt }), [transport]);

  return (
    <div className="flex flex-col relative flex-1 min-h-0">
      <div
        ref={vpRef}
        className="thread-viewport flex-1 overflow-y-auto overflow-x-hidden px-7 pt-5 pb-4"
        onScroll={onScroll}
        onWheel={(e) => interruptAutoScroll(e.currentTarget, e.deltaY < 0)}
        onPointerDown={(e) => {
          if (!isInteractiveScrollTarget(e.target)) interruptAutoScroll(e.currentTarget);
        }}
        onTouchStart={(e) => interruptAutoScroll(e.currentTarget)}
      >
        <div ref={colRef} className="w-full max-w-[780px] mx-auto flex flex-col gap-4 pb-12">
          <ThreadPrimitive.Messages>
            {({ message }) => {
              const sm = p.msgMap.get(message.id);
              if (!sm) return null;
              if (isCompactionMessage(sm)) return <CompactionDividerRow msg={sm} />;
              if (sm.role === "user") return <UserPromptCard msg={sm} onEditInComposer={p.onEditInComposer} />;
              const prevPrompt = p.precedingUserPromptById.get(sm.id);
              const isLatestActive = isBusy && sm.id === p.latestAssistantId;
              return (
                <AssistantMessageRow
                  msg={sm} isLatestActive={isLatestActive}
                  latestRunId={p.latestRunTarget?.messageId === sm.id ? p.latestRunTarget.runId : null}
                  suppressedRunIds={p.suppressedRunIdsByMsgId.get(sm.id)}
                  activeTurnPhase={isLatestActive ? state.activeTurnPhase : null}
                  activeThinkingDurationMs={isLatestActive ? effThinkMs : null}
                  thinkingStartedAtMs={isLatestActive ? p.thinkingStartedAtMs : null}
                  deviceKind={p.deviceKind} canRetry={!readOnly && !isBusy && Boolean(prevPrompt)}
                  retryPrompt={prevPrompt} onRetry={handleRetry} onEditInComposer={p.onEditInComposer}
                />
              );
            }}
          </ThreadPrimitive.Messages>
          {!readOnly && state.isCheckingPrompt && (
            <div className="flex items-center gap-2 text-[13.5px] text-chat-secondary p-0.5"><span className="mini-spinner" aria-hidden="true" /><span>{pick("Checking intent and prompt…", "正在识别意图与检查用例…")}</span></div>
          )}
          {showPostRunSummary && (
            <div className="w-full flex justify-start" role="status" aria-live="polite">
              <div className="harness-status-pill">
                <span className="mini-spinner mini-spinner-sm" aria-hidden="true" />
                <span>{pick("Summarizing verification results…", "正在汇总验收结论…")}</span>
              </div>
            </div>
          )}
          {!readOnly && state.pendingQuestion && <AskUserCard question={state.pendingQuestion} />}
        </div>
      </div>
      <div className={cx("composer-dock", readOnly && (cost ? "!pt-1.5 !pb-2.5" : "!p-0 !h-0 !bg-none !backdrop-blur-none"))}>
        {!readOnly && !hasInlineStatus && !showPostRunSummary && (
          <div className="pointer-events-none absolute left-7 right-7 bottom-[calc(100%-2px)] z-20 flex justify-center">
            <div className="w-full max-w-[780px]">
              <LivePhaseBar isBusy={isBusy} phase={state.activeTurnPhase} harnessStatus={state.harnessStatus} thinkingDurationMs={effThinkMs} thinkingStartedAtMs={p.thinkingStartedAtMs} compilingLabel={compLabel} busyStartedAtMs={compiling?.startedAtMs ?? state.activeTurnStartedAtMs ?? null} />
            </div>
          </div>
        )}
        <button
          type="button" className={cx("scroll-bottom-pill", away && "is-visible")}
          aria-hidden={!away} tabIndex={away ? 0 : -1} aria-label={pick("Scroll to bottom", "回到底部")} title={pick("Scroll to bottom", "回到底部")}
          onClick={handleScrollToBottom}
        >
          {isBusy && <span className="scroll-bottom-pulse" aria-hidden="true" />}
          <ArrowDown size={14} strokeWidth={2} aria-hidden="true" />
        </button>
        <div className="w-full max-w-[780px] mx-auto flex flex-col gap-2">
          {!readOnly && p.showAuthBanner && p.authBanner}
          {!readOnly && (state.followUpQueue?.length ?? 0) > 0 && <FollowUpQueueBar items={state.followUpQueue ?? []} />}
          {!readOnly && p.composer}
          {!readOnly && p.composerFooterNote && <div className="text-center text-[11px] leading-[1.3] text-chat-tertiary select-none">{p.composerFooterNote}</div>}
          {cost && <div className="mt-[5px] text-center text-[11px] leading-[1.3] text-chat-tertiary select-none cursor-default tabular max-[480px]:hidden" title={cost.tooltip}>{cost.compactSummary}</div>}
        </div>
      </div>
    </div>
  );
}

export interface ChatThreadProps {
  state: SwiftChatState;
  readOnly?: boolean;
  isHydrated?: boolean;
  initialPlatform?: PlatformKind | null;
  deviceKind?: "mobile" | "browser" | "desktop";
  initialDeviceLabel?: string | null;
  thinkingStartedAtMs?: number | null;
  thinkingFloorMs?: number | null;
  insertSignal?: FillSignal | null;
  onConsumeInsertSignal?: (nonce: number) => void;
  authBanner?: ReactNode;
  showAuthBanner?: boolean;
  formatDeviceBadge?: (raw: string | null | undefined, platform: PlatformKind) => string;
  summarizeCost?: typeof summarizeSessionCost;
  composerOverride?: ReactNode;
  starterItems?: readonly StarterPromptCard[];
  renderStarterCard?: (item: StarterPromptCard, ctx: { disabled: boolean; onSelect: () => void }) => ReactNode;
  composerFooterNote?: string;
  starterHeader?: ReactNode;
  emptyStateSubtitle?: ReactNode;
}

const noopEdit = () => undefined;

export function ChatThread({
  state, readOnly = false, isHydrated = true, initialPlatform = null, deviceKind, initialDeviceLabel = null,
  thinkingStartedAtMs, thinkingFloorMs, insertSignal, onConsumeInsertSignal,
  authBanner, showAuthBanner, formatDeviceBadge, summarizeCost, composerOverride, starterItems, renderStarterCard,
  composerFooterNote, starterHeader, emptyStateSubtitle,
}: ChatThreadProps) {
  const { pick, isZh } = useChatLang();
  const extension = useWorkbenchExtension();
  const llm = useWorkbenchStore((store) => store.settings?.llm);
  const transport = useHostTransport();
  const [fillSignal, setFillSignal] = useState<FillSignal | null>(null);
  const [fallbackReady, setFallbackReady] = useState(false);
  const consumeFill = useCallback((n: number) => setFillSignal((p) => (p?.nonce === n ? null : p)), []);
  const msgs = Array.isArray(state.messages) ? state.messages : [];
  const isBusy = Boolean(state.isRunning || state.isCheckingPrompt);
  const knownPlatform = useMemo(
    () => inferPlatformHint({ serial: transport.serial, platform: state.platform, deviceKind: state.deviceKind }) ?? initialPlatform,
    [transport.serial, state.platform, state.deviceKind, initialPlatform],
  );
  useEffect(() => {
    if (isHydrated || knownPlatform) { setFallbackReady(false); return; }
    const t = window.setTimeout(() => setFallbackReady(true), 1200);
    return () => clearTimeout(t);
  }, [isHydrated, knownPlatform, transport.serial]);

  const awaiting = !isHydrated && !knownPlatform && !fallbackReady;
  const platform = useMemo(
    () => knownPlatform ?? normalizePlatform({ platform: state.platform, deviceKind: state.deviceKind, serial: transport.serial, fallbackPlatform: initialPlatform }),
    [knownPlatform, state.platform, state.deviceKind, transport.serial, initialPlatform],
  );
  const effectiveDeviceKind: "mobile" | "browser" | "desktop" =
    deviceKind === "desktop" || platform === "desktop"
      ? "desktop"
      : deviceKind === "browser" || platform === "web"
        ? "browser"
        : state.deviceKind ?? deviceKind ?? "mobile";
  const defaultShowAuth = useMemo(() => isHydrated && !(llm ? canUseLlm(llm) : state.hasApiKey), [state, isHydrated, llm]);
  const showAuth = showAuthBanner ?? defaultShowAuth;
  const effectiveAuthBanner = authBanner !== undefined ? authBanner : <ApiKeyPromptCard />;
  const msgMap = useMemo(() => new Map(msgs.map((m) => [m.id, m])), [msgs]);
  const prevPromptMap = useMemo(() => {
    const map = new Map<string, string>();
    let last = "";
    for (const m of msgs) { if (m.role === "user") last = m.text ?? ""; else if (last) map.set(m.id, last); }
    return map;
  }, [msgs]);
  const latestAssistantId = useMemo(() => {
    const l = msgs[msgs.length - 1];
    return !l || l.role === "user" || isCompactionMessage(l) ? null : l.id;
  }, [msgs]);
  const suppressedRunIdsByMsgId = useMemo(() => {
    const ownerByRunId = new Map<string, string>();
    const result = new Map<string, ReadonlySet<string>>();
    for (const m of msgs) {
      const seenHere: string[] = [];
      if (m.runCard?.runId?.trim()) seenHere.push(m.runCard.runId.trim());
      for (const tc of m.toolCalls ?? []) {
        const rid = tc.runCard?.runId?.trim();
        if (rid) seenHere.push(rid);
      }
      if (seenHere.length === 0) continue;
      let suppressed: Set<string> | null = null;
      for (const rid of seenHere) {
        const owner = ownerByRunId.get(rid);
        if (!owner) {
          ownerByRunId.set(rid, m.id);
        } else if (owner !== m.id) {
          if (!suppressed) suppressed = new Set();
          suppressed.add(rid);
        }
      }
      if (suppressed && suppressed.size > 0) result.set(m.id, suppressed);
    }
    return result;
  }, [msgs]);
  const latestRunTarget = useMemo(() => {
    const ownerByRunId = new Map<string, string>();
    let latest: { messageId: string; runId: string } | null = null;
    for (const m of msgs) {
      if (m.runCard?.runId?.trim()) {
        const rid = m.runCard.runId.trim();
        if (!ownerByRunId.has(rid)) ownerByRunId.set(rid, m.id);
        latest = { messageId: ownerByRunId.get(rid)!, runId: rid };
      }
      for (const tc of m.toolCalls ?? []) {
        const rid = tc.runCard?.runId?.trim();
        if (rid) {
          if (!ownerByRunId.has(rid)) ownerByRunId.set(rid, m.id);
          latest = { messageId: ownerByRunId.get(rid)!, runId: rid };
        }
      }
    }
    return latest;
  }, [msgs]);

  const userHistory = useMemo(() => msgs.filter((m) => m.role === "user").map((m) => m.text ?? ""), [msgs]);
  const threadMessages = useMemo<ThreadMessageLike[]>(
    () => msgs.map((m) => ({ id: m.id, role: m.role === "user" ? "user" : "assistant", content: [{ type: "text", text: m.text || " " }], createdAt: new Date(Number.isFinite(m.createdAtMs) ? m.createdAtMs : 0) })),
    [msgs],
  );
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages: threadMessages, isRunning: !readOnly && isBusy, convertMessage: (m) => m,
    onNew: async (a: AppendMessage) => {
      if (readOnly) return;
      const pt = a.content.find((x) => x.type === "text");
      if (pt?.type === "text" && pt.text.trim()) transport.dispatch({ type: "send", text: pt.text.trim() });
    },
    onCancel: async () => { if (!readOnly) transport.dispatch({ type: "stop" }); },
  });

  const handleEdit = useCallback((text: string) => setFillSignal((p) => ({ text, nonce: (p?.nonce ?? 0) + 1 })), []);
  const handleStop = useCallback(() => transport.dispatch({ type: "stop" }), [transport]);
  const handleSteer = useCallback((text: string) => transport.dispatch({ type: "steer", text }), [transport]);
  const handleQueue = useCallback(
    (text: string, images?: ChatImageAttachment[]) => transport.dispatch(images?.length ? { type: "enqueueFollowUp", text, images } : { type: "enqueueFollowUp", text }),
    [transport],
  );
  const handleExport = useCallback(
    () => transport.shell.exportTranscript(formatTranscriptMarkdown(msgs, { sessionId: state.activeSessionId, deviceLabel: state.deviceLabel, platform, modelId: state.piModel, thinkingLevel: state.piThinkingLevel })),
    [transport, msgs, state.activeSessionId, state.deviceLabel, platform, state.piModel, state.piThinkingLevel],
  );

  const effectiveContextState = useMemo(
    () => resolveEffectiveContextWindowState(state.contextWindowState, msgs, state.piModel),
    [state.contextWindowState, msgs, state.piModel],
  );
  const isCentered = msgs.length === 0;
  const usePi = state.usePiHarness !== false;
  const composer = readOnly
    ? null
    : composerOverride !== undefined
      ? composerOverride
      : (
        <ChatComposer
          placeholder={isBusy && usePi ? pick("Running · Enter to queue · ⌘↵ to steer", "执行中，回车加入排队 · ⌘↵ 立即插话") : pick("Describe actions and expected outcomes, / commands, @ mentions…", "描述操作和预期结果，/ 命令，@ 引用…")}
          isCentered={isCentered} isBusy={isBusy} usePiHarness={usePi} hasPendingQuestion={Boolean(state.pendingQuestion)}
          piModel={state.piModel ?? state.availablePiModels?.[0] ?? ""} availablePiModels={state.availablePiModels}
          piThinkingLevel={state.piThinkingLevel ?? "medium"}
          skills={Array.isArray(state.skills) ? state.skills : []} userHistory={userHistory}
          fillSignal={fillSignal} insertSignal={insertSignal} onConsumeFillSignal={consumeFill}
          onConsumeInsertSignal={onConsumeInsertSignal} contextWindowState={effectiveContextState}
          mentionSources={state.mentionSources} goldenCases={Array.isArray(state.goldenCases) ? state.goldenCases : []}
          platform={platform} onStop={handleStop} onSteer={handleSteer} onEnqueueFollowUp={handleQueue} onExportTranscript={handleExport}
        />
      );
  const rawBadgeLabel = state.deviceLabel?.trim() || initialDeviceLabel?.trim() || "";
  const badgeText = (formatDeviceBadge ?? formatDeviceBadgeText)(rawBadgeLabel, platform);
  const rawSerial = transport.serial?.trim() || "";
  const badgeTitle = rawBadgeLabel
    ? (rawSerial && !rawBadgeLabel.includes(rawSerial) ? `${rawBadgeLabel} (${rawSerial})` : rawBadgeLabel)
    : (rawSerial || badgeText);
  const routeHash = typeof window !== "undefined" ? window.location.hash : "";
  const isUsbSession = rawBadgeLabel.includes("USB") || routeHash.startsWith("#/device/usb/");
  const isVmSession = routeHash.startsWith("#/device/vm/");
  const copySubtitle = emptyStateCopy(platform, isUsbSession, isVmSession, pick);
  const defaultStarters = useMemo(() => getPlatformStarterPrompts(platform, pick), [platform, pick]);
  const extensionStarters = useMemo(() => {
    if (!extension?.getStarterPrompts) return null;
    const custom = extension.getStarterPrompts({
      platform,
      deviceKind: effectiveDeviceKind,
      serial: transport.serial,
      deviceLabel: state.deviceLabel ?? initialDeviceLabel,
      isZh,
    });
    return custom && custom.length > 0 ? normalizeStarterPromptItems(custom) : null;
  }, [extension, platform, effectiveDeviceKind, transport.serial, state.deviceLabel, initialDeviceLabel, isZh]);
  const starters = starterItems ?? extensionStarters ?? defaultStarters;

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root
        className={cx(
          "thread-root flex flex-col relative w-full h-full",
          readOnly && "[&_.msg-user-actions>button:nth-child(2)]:hidden [&_.prompt-summary-card_.prompt-action-btn:nth-child(2)]:hidden [&_.reject-card_.pill-btn]:hidden",
        )}
        data-device-kind={effectiveDeviceKind}
        data-platform={platform}
        data-readonly={readOnly ? "true" : undefined}
      >
        {isCentered && readOnly ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center select-none">
            <span className="text-[13.5px] font-medium text-chat-tertiary">{pick("No messages yet", "暂无对话消息")}</span>
          </div>
        ) : isCentered ? (
          <div className="empty-stage">
            <div className="w-full max-w-[720px] min-w-0 my-auto flex flex-col items-center gap-5">
              <div className="text-center flex flex-col items-center gap-2 max-w-full min-w-0">
                <div className="hero-context-row" title={awaiting ? undefined : badgeTitle}>
                  {awaiting ? (
                    <span className="mini-spinner mini-spinner-sm" aria-hidden="true" />
                  ) : platform === "desktop" ? (
                    <Monitor size={14} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
                      {platform === "web"
                        ? <path d="M1.5 2.5h13v11h-13zM2 6h12" />
                        : <><rect x="4" y="1" width="8" height="14" rx="2" /><path d="M7 12.5h2" /></>}
                    </svg>
                  )}
                  <span className="hero-device">{awaiting ? pick("Connecting device session…", "正在连接设备会话…") : badgeText}</span>
                  {!awaiting && state.deviceEnvSummary?.trim() && (
                    <span className="hero-env-chip" title={state.deviceEnvSummary.trim()}>{!isUsbSession && !isVmSession && platform !== "web" && platform !== "desktop" && pick("Env: ", "当前环境：")}{state.deviceEnvSummary.trim()}</span>
                  )}
                </div>
                <h1 className="m-0 text-[24px] max-[520px]:text-[20px] font-semibold leading-[1.2] tracking-[-0.025em] text-chat-text">
                  {awaiting ? pick("Getting ready…", "准备就绪中…") : pick("What would you like to check?", "这次要检查什么？")}
                </h1>
                <p className="m-0 text-[13px] leading-[1.56] text-chat-secondary max-w-[520px]">
                  {awaiting ? pick("Syncing device platform and session context…", "正在同步设备平台与会话上下文，请稍候") : (emptyStateSubtitle ?? copySubtitle)}
                </p>
              </div>
              {showAuth && effectiveAuthBanner}
              <LivePhaseBar isBusy={isBusy} phase={state.activeTurnPhase} harnessStatus={state.harnessStatus} thinkingDurationMs={maxOptionalMs(state.activeThinkingDurationMs, thinkingFloorMs)} thinkingStartedAtMs={thinkingStartedAtMs} busyStartedAtMs={state.activeTurnStartedAtMs ?? null} />
              {state.pendingQuestion && <AskUserCard question={state.pendingQuestion} />}
              {(state.followUpQueue?.length ?? 0) > 0 && <FollowUpQueueBar items={state.followUpQueue ?? []} />}
              {composer}
              {composerFooterNote && <div className="text-center text-[11px] leading-[1.3] text-chat-tertiary select-none -mt-3">{composerFooterNote}</div>}
              {!awaiting && !isUsbSession && starters.length > 0 && (
                <section className="starters" aria-label={pick("Starter prompts", "任务示例")}>
                  {starterHeader}
                  <ul className="starter-grid">
                    {starters.map((item) => {
                      const disabled = isBusy || Boolean(state.pendingQuestion);
                      const onSelect = () => handleEdit(item.prompt);
                      if (renderStarterCard) {
                        return <li key={item.id}>{renderStarterCard(item, { disabled, onSelect })}</li>;
                      }
                      const Icon = STARTER_ICONS[item.icon];
                      return (
                        <li key={item.id}>
                          <button
                            type="button" className="starter-card" title={item.subtitle} aria-description={item.subtitle}
                            disabled={disabled}
                            onClick={onSelect}
                          >
                            <span className="starter-card-icon"><Icon size={14} strokeWidth={1.6} aria-hidden="true" /></span>
                            <span className="starter-card-body">
                              <span className="starter-card-head">
                                <span className="starter-card-title">{item.title}</span>
                                <span className="starter-card-steps tabular">{pick(item.stepCount === 1 ? "1 step" : `${item.stepCount} steps`, `${item.stepCount} 步`)}</span>
                              </span>
                              <span className="starter-card-subtitle">{item.subtitle}</span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
            </div>
          </div>
        ) : (
          <ActiveChatStage
            state={state} deviceKind={effectiveDeviceKind} readOnly={readOnly} showAuthBanner={!readOnly && showAuth} authBanner={effectiveAuthBanner} composerFooterNote={composerFooterNote} msgMap={msgMap} precedingUserPromptById={prevPromptMap}
            latestAssistantId={latestAssistantId} suppressedRunIdsByMsgId={suppressedRunIdsByMsgId} latestRunTarget={latestRunTarget}
            thinkingStartedAtMs={thinkingStartedAtMs} thinkingFloorMs={thinkingFloorMs}
            summarizeCostFn={summarizeCost ?? summarizeSessionCost}
            composer={composer} onEditInComposer={readOnly ? noopEdit : handleEdit}
          />
        )}
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

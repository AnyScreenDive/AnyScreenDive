import { Check, ChevronRight, Copy } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import { formatDurationMs } from "./aguiNormalizer";

export interface ThinkingTimerState { key: string; startedAtMs: number | null; accumulatedMs: number }
export interface AdvanceThinkingTimerInput {
  key: string; pendingKey: string; isTurnRunning: boolean; isThinking: boolean;
  baselineDurationMs: number | null | undefined; nowMs: number;
}

const posOrZero = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function maxOptionalMs(...values: Array<number | null | undefined>): number | null {
  let best: number | null = null;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) best = best === null ? v : Math.max(best, v);
  }
  return best;
}

export function advanceThinkingTimer(prev: ThinkingTimerState | null, input: AdvanceThinkingTimerInput): ThinkingTimerState | null {
  const { key, pendingKey, isTurnRunning, isThinking, baselineDurationMs, nowMs } = input;
  const base = posOrZero(baselineDurationMs);
  if (!isTurnRunning && !isThinking) return null;
  const same = prev !== null && (prev.key === key || (prev.key === pendingKey && key !== pendingKey));
  const prevAcc = same ? prev.accumulatedMs : 0;
  const prevLive = same && prev.startedAtMs !== null ? Math.max(0, nowMs - prev.startedAtMs) : 0;
  const high = Math.max(prevAcc, prevLive, base);
  if (isThinking) {
    let start = same && prev.startedAtMs !== null ? (base > prevLive + 50 ? nowMs - base : prev.startedAtMs) : nowMs - high;
    if (nowMs - start < prevAcc) start = nowMs - prevAcc;
    return prev && prev.key === key && prev.startedAtMs === start && prev.accumulatedMs === high
      ? prev : { key, startedAtMs: start, accumulatedMs: high };
  }
  if (!same && base === 0) return null;
  return prev && prev.key === key && prev.startedAtMs === null && prev.accumulatedMs === high
    ? prev : { key, startedAtMs: null, accumulatedMs: high };
}

export function computeThinkingAnchor(prevAnchorMs: number | null, isThinking: boolean, baselineDurationMs: number | null | undefined, nowMs: number): number | null {
  if (!isThinking) return null;
  const base = posOrZero(baselineDurationMs);
  return prevAnchorMs === null || base > Math.max(0, nowMs - prevAnchorMs) + 50 ? nowMs - base : prevAnchorMs;
}

export function computeLiveThinkingMs(anchorStartMs: number | null, nowMs: number, baselineDurationMs?: number | null): number {
  const base = typeof baselineDurationMs === "number" && Number.isFinite(baselineDurationMs) && baselineDurationMs >= 0 ? baselineDurationMs : null;
  if (anchorStartMs === null) return base ?? 0;
  const elapsed = Math.max(0, nowMs - anchorStartMs);
  return base !== null ? Math.max(elapsed, base) : elapsed;
}

export function useLiveThinkingDurationMs(isThinking: boolean, durationMs?: number | null, externalAnchorStartMs?: number | null): number {
  const base = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null;
  const ext = typeof externalAnchorStartMs === "number" && Number.isFinite(externalAnchorStartMs) && externalAnchorStartMs > 0 ? externalAnchorStartMs : null;
  const localRef = useRef<number | null>(null);
  const lastRef = useRef<number>(base ?? 0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const sampleNow = isThinking ? Math.max(nowMs, Date.now()) : nowMs;
  localRef.current = isThinking ? (ext ?? computeThinkingAnchor(localRef.current, true, base, sampleNow)) : null;
  useEffect(() => {
    if (!isThinking) return;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isThinking]);
  if (isThinking) return (lastRef.current = computeLiveThinkingMs(ext ?? localRef.current, sampleNow, base));
  return base !== null ? (lastRef.current = base) : lastRef.current;
}

export const ThinkingDrawer = memo(function ThinkingDrawer({
  text, isThinking, hasAnswer, durationMs, thinkingStartedAtMs,
}: { text: string; isThinking: boolean; hasAnswer: boolean; durationMs?: number | null; thinkingStartedAtMs?: number | null }) {
  const { shell } = useHostTransport();
  const { pick } = useChatLang();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const effectiveMs = useLiveThinkingDurationMs(isThinking, durationMs, thinkingStartedAtMs);
  const prevAns = useRef(hasAnswer);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const trimmed = text.trim();
  const paragraphs = useMemo(
    () => (trimmed ? trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean) : []),
    [trimmed],
  );
  useEffect(() => {
    if (!prevAns.current && hasAnswer && !isThinking) setExpanded(false);
    prevAns.current = hasAnswer;
  }, [hasAnswer, isThinking]);
  useEffect(() => {
    if (!isThinking || !expanded || !stickToBottomRef.current) return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, [isThinking, expanded, trimmed]);
  const toggleExpanded = useCallback(() => {
    setExpanded((p) => {
      if (!p) stickToBottomRef.current = true;
      return !p;
    });
  }, []);
  const handleBodyScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const dist = el.scrollHeight - el.clientHeight - top;
    if (top < lastScrollTopRef.current - 2) stickToBottomRef.current = false;
    else stickToBottomRef.current = dist <= 24;
    lastScrollTopRef.current = top;
  }, []);
  const handleCopy = useCallback(() => {
    if (!trimmed) return;
    void shell.copyText(trimmed);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, [shell, trimmed]);
  if (!trimmed && !isThinking) return null;
  const dur = effectiveMs >= 100 ? formatDurationMs(effectiveMs) : null;
  const title = isThinking
    ? (dur ? pick(`Thinking · ${dur}`, `正在思考 · ${dur}`) : pick("Thinking…", "正在思考…"))
    : dur ? pick(`Thought · ${dur}`, `思考过程 · ${dur}`) : pick("Thought process", "思考过程");
  return (
    <div className={cx("thinking-block flex flex-col gap-[5px]", isThinking && "is-live")} data-live={isThinking ? "true" : "false"}>
      <div className="flex items-center justify-between gap-2">
        <button type="button" className={cx("thinking-toggle self-start inline-flex items-center gap-1.5 border-0 bg-transparent text-[12px] font-medium py-0.5 pr-[7px] pl-[3px] rounded-[6px] cursor-pointer outline-none", isThinking ? "text-chat-secondary" : "text-chat-tertiary")} aria-expanded={expanded} onClick={toggleExpanded}>
          {isThinking ? <span className="thinking-pulse-dot" aria-hidden="true" /> : <ChevronRight className={cx("tool-call-chevron", expanded && "is-open")} size={11} strokeWidth={1.8} aria-hidden="true" />}
          <span className="tabular">{title}</span>
          {isThinking && trimmed && <ChevronRight className={cx("tool-call-chevron", expanded && "is-open")} size={10} strokeWidth={1.8} aria-hidden="true" />}
        </button>
        {expanded && trimmed && (
          <button
            type="button"
            className={cx("thinking-copy-btn inline-flex items-center gap-1 border-0 bg-transparent text-chat-tertiary text-[11px] font-medium px-1.5 py-0.5 rounded-[5px] cursor-pointer shrink-0", copied && "is-copied text-chat-green")}
            onClick={handleCopy}
            title={copied ? pick("Copied", "已复制") : pick("Copy thinking process", "复制思考过程")}
          >
            {copied ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
            <span>{copied ? pick("Copied", "已复制") : pick("Copy", "复制")}</span>
          </button>
        )}
      </div>
      {expanded && trimmed && (
        <div
          ref={bodyRef}
          onScroll={handleBodyScroll}
          onWheel={(e) => { if (e.deltaY < 0) stickToBottomRef.current = false; }}
          className="thinking-body ml-[5px] px-3 py-2 border-l-[1.5px] border-chat-border-strong rounded-r-[9px] bg-chat-card text-chat-secondary text-[12px] leading-[1.56] max-h-[260px] overflow-y-auto select-text"
          role="region"
          aria-label={pick("Thinking content", "思考内容")}
        >
          <div className="flex flex-col gap-2">
            {paragraphs.map((para, i) => (
              <p key={i} className="m-0 whitespace-pre-wrap break-words">{para}</p>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});

import {
  AlertTriangle, ArrowRight, Check, CheckCircle2, ChevronRight, Copy, ExternalLink, Info, Minus, X, XCircle,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import { safeChatUrl } from "../lib/safeUrl.ts";
import type { AgUiAssertionItem, AgUiKeyValueRow, AgUiSurface, AgUiTone } from "../types";
import { formatDurationMs, normalizeAgUiSurfaces } from "./aguiNormalizer";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { RichEditorialText } from "./RichEditorialText";

const toneCls = (t?: AgUiTone | null) => `tone-${t && ["success", "warning", "error", "info"].includes(t) ? t : "neutral"}`;
const CALLOUT_ICONS = { success: CheckCircle2, error: XCircle, warning: AlertTriangle, info: Info };
const CARD_CLS = "w-full rounded-[13px] border border-chat-border bg-chat-card px-[13px] py-3 flex flex-col gap-2.5 shadow-(--shadow-card)";
const NON_COPYABLE_KV_KEYS = new Set(["来源", "环境", "登录状态", "Source", "Environment"]);
const KV_SOURCE_LABELS: Record<string, string> = {
  get device_probe() { return chatPick("Device Probe", "设备探针"); },
  get adb_probe() { return chatPick("ADB Probe", "ADB 探针"); },
  get cdp_probe() { return chatPick("Browser Probe", "浏览器探针"); },
  get settings() { return chatPick("Settings", "设置"); },
  get conversation() { return chatPick("Conversation Context", "对话上下文"); },
  get device_runtime() { return chatPick("Device Runtime", "设备运行态"); },
};
const STEP_STATUS_LABELS: Record<string, string> = {
  get pending() { return chatPick("Pending", "待执行"); },
  get running() { return chatPick("Running", "执行中"); },
  get done() { return chatPick("Done", "已完成"); },
  get error() { return chatPick("Failed", "失败"); },
  get skipped() { return chatPick("Skipped", "已跳过"); },
};

function formatKvValue(key: string, value: string): string {
  const k = key.trim();
  if (k === "来源" || k === "Source") {
    const t = value.trim();
    return KV_SOURCE_LABELS[t] ?? KV_SOURCE_LABELS[t.toLowerCase()] ?? value;
  }
  return value;
}

function metricValueClasses(v: string): string {
  const t = v.trim();
  if (/^[A-Za-z0-9._:/-]{11,}$/.test(t)) return "agui-metric-value is-code tabular";
  const w = Array.from(t).reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? 1.8 : 1), 0);
  return w > 11 ? "agui-metric-value is-compact tabular" : "agui-metric-value tabular";
}

function KeyValueRowView({ row }: { row: AgUiKeyValueRow }) {
  const { shell } = useHostTransport();
  const [copied, setCopied] = useState(false);
  const displayValue = useMemo(() => formatKvValue(row.key, row.value), [row.key, row.value]);
  const canCopy = row.copyable !== false && !NON_COPYABLE_KV_KEYS.has(row.key.trim());
  return (
    <div className={`agui-kv-row ${toneCls(row.tone)}`}>
      <span className="text-chat-secondary font-medium break-words">{row.key}</span>
      <span className={cx("agui-kv-value font-medium break-words select-text", row.mono && "font-chat-mono text-[11.5px]")}>{displayValue}</span>
      {canCopy && (
        <button
          type="button" className={cx("agui-kv-copy", copied && "is-copied")}
          title={copied ? chatPick("Copied", "已复制") : chatPick(`Copy ${row.key}`, `复制 ${row.key}`)}
          aria-label={copied ? chatPick(`Copied ${row.key}`, `已复制 ${row.key}`) : chatPick(`Copy ${row.key}`, `复制 ${row.key}`)}
          onClick={() => { void shell.copyText(displayValue); setCopied(true); setTimeout(() => setCopied(false), 1200); }}
        >
          {copied ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}

function AssertionMatrixRow({ item, onOpenFrame }: { item: AgUiAssertionItem; onOpenFrame: () => void }) {
  const [expanded, setExpanded] = useState(item.passed === false);
  const stCls = item.passed === true ? "is-pass" : item.passed === false ? "is-fail" : "is-skip";
  const hasDetail = Boolean(item.reason || item.frameUrl);
  return (
    <div className={cx("rounded-[9px] border bg-chat-surface overflow-hidden", item.passed === false ? "border-(--red-border)" : "border-chat-border")}>
      <button
        type="button" disabled={!hasDetail} aria-expanded={hasDetail ? expanded : undefined}
        className={cx("agui-assert-toggle w-full flex items-center gap-[7px] px-2.5 py-[7px] border-0 bg-transparent text-chat-text text-[12px] text-left", hasDetail ? "is-interactive cursor-pointer" : "cursor-default")}
        onClick={() => hasDetail && setExpanded((v) => !v)}
      >
        <span className="text-[11px] font-semibold text-chat-tertiary min-w-[22px] shrink-0 tabular">#{item.index}</span>
        <span className="font-medium leading-[1.4] min-w-0">{item.label}</span>
        <span className="spacer" />
        {typeof item.videoTimeSec === "number" && Number.isFinite(item.videoTimeSec) && (
          <span className="assert-time-chip tabular">{item.videoTimeSec.toFixed(1)}s</span>
        )}
        <span className={`assert-badge ${stCls}`}>
          {item.passed === true ? chatPick("Pass", "通过") : item.passed === false ? chatPick("Fail", "未通过") : chatPick("Unreviewed", "未审")}
        </span>
        {hasDetail && <ChevronRight className={cx("tool-call-chevron", expanded && "is-open")} size={11} strokeWidth={1.8} aria-hidden="true" />}
      </button>
      {expanded && hasDetail && (
        <div className="px-2.5 pb-[9px] pl-[39px] flex flex-col gap-[7px]">
          {item.reason && (
            <div className={cx("text-[11.5px] leading-[1.48] select-text", item.passed === false ? "text-chat-red" : "text-chat-secondary")}>{item.reason}</div>
          )}
          {item.frameUrl && (
            <button type="button" className="agui-assert-thumb-btn" onClick={onOpenFrame} title={chatPick("View evidence frame", "点击放大查看证据帧")}>
              <img className="w-9 h-7 rounded-[5px] object-cover bg-[#0d1117] block" src={item.frameUrl} alt={`#${item.index} ${item.label}`} loading="lazy" draggable={false} />
              <span>{chatPick("Evidence frame", "查看证据帧")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function localizeGalleryTitle(raw?: string | null): string {
  const t = (raw ?? "").trim();
  if (!t) return chatPick("Key screenshots", "关键截图");
  const m = /^Screenshots\s*\((\d+)\)$/i.exec(t);
  if (m) return chatPick(`Screenshots (${m[1]})`, `关键截图（${m[1]}）`);
  return t;
}

function localizeGalleryItemLabel(raw?: string | null): string {
  const t = (raw ?? "").trim();
  if (!t) return "";
  if (/^Current Screenshot$/i.test(t)) return chatPick("Current screenshot", "当前截图");
  const m = /^Screenshot\s*#?(\d+)$/i.exec(t);
  if (m) return chatPick(`Screenshot #${m[1]}`, `截图 #${m[1]}`);
  return t;
}

function ScreenshotGallerySection({
  surface, onOpenLightbox,
}: {
  surface: Extract<AgUiSurface, { kind: "screenshot_gallery" }>;
  onOpenLightbox: (imgs: LightboxImage[], i: number) => void;
}) {
  const { isZh, pick } = useChatLang();
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [hasFadeRight, setHasFadeRight] = useState(false);
  const updateFade = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const next = el.scrollWidth - el.scrollLeft - el.clientWidth > 2;
    setHasFadeRight((cur) => (cur === next ? cur : next));
  }, []);
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    updateFade();
    const raf = window.requestAnimationFrame(updateFade);
    window.addEventListener("resize", updateFade);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(updateFade) : null;
    ro?.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updateFade);
      ro?.disconnect();
    };
  }, [surface.items.length, updateFade]);

  const title = useMemo(() => localizeGalleryTitle(surface.title), [surface.title, isZh]);
  const localizedItems = useMemo(
    () => surface.items.map((it) => ({ ...it, label: localizeGalleryItemLabel(it.label) })),
    [surface.items, isZh],
  );
  const imgs: LightboxImage[] = localizedItems.map((it) => ({
    src: it.imageUrl, label: it.label, caption: it.caption ?? undefined, timestamp: it.timestamp ?? undefined,
  }));
  return (
    <section className={CARD_CLS} aria-label={title}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-[13px] font-semibold text-chat-text">{title}</div>
        <span className="text-[11px] font-medium text-chat-tertiary tabular">{pick(`${localizedItems.length} image${localizedItems.length === 1 ? "" : "s"}`, `${localizedItems.length} 张`)}</span>
      </div>
      <div
        ref={stripRef}
        onScroll={updateFade}
        className={cx("agui-gallery-strip flex gap-[9px] overflow-x-auto pb-0.5", hasFadeRight && "has-fade-right")}
      >
        {localizedItems.map((it, i) => (
          <button key={`${surface.id}-s-${i}`} type="button" className="agui-gallery-tile" onClick={() => onOpenLightbox(imgs, i)} title={pick(`Inspect ${it.label}`, `点击放大查看 ${it.label}`)}>
            <div className="w-fit max-w-full rounded-[7px] overflow-hidden bg-chat-card border border-chat-border flex items-center justify-center mx-auto">
              <img className="w-auto h-auto max-w-[232px] max-h-[176px] min-h-[64px] object-contain block" src={it.imageUrl} alt={it.label} loading="lazy" draggable={false} />
            </div>
            <div className="flex flex-col gap-px px-0.5 min-w-0">
              <span className="text-[11.5px] font-medium truncate text-chat-text">{it.label}</span>
              {(it.caption || it.timestamp) && (
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  {it.caption && <span className="text-[11px] truncate text-chat-secondary min-w-0">{it.caption}</span>}
                  {it.timestamp && <span className="text-[11px] font-medium text-chat-tertiary whitespace-nowrap shrink-0 tabular">{it.timestamp}</span>}
                </div>
              )}
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

export const AgUiSurfaceRenderer = memo(function AgUiSurfaceRenderer({
  surface, onOpenLightbox, onEditInComposer,
}: { surface: AgUiSurface; onOpenLightbox: (imgs: LightboxImage[], i: number) => void; onEditInComposer: (text: string) => void }) {
  useChatLang();
  const transport = useHostTransport();

  switch (surface.kind) {
    case "metric_grid":
      return (
        <section className={CARD_CLS} aria-label={surface.title || chatPick("Metrics overview", "指标概览")}>
          {(surface.title || surface.subtitle) && (
            <div className="flex flex-col gap-0.5">
              {surface.title && <div className="text-[13px] font-semibold tracking-[-0.012em] text-chat-text">{surface.title}</div>}
              {surface.subtitle && <div className="text-[11.5px] leading-[1.4] text-chat-secondary">{surface.subtitle}</div>}
            </div>
          )}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(156px,1fr))] gap-2">
            {surface.items.map((it, idx) => (
              <div key={`${surface.id}-m-${idx}`} className={`agui-metric-tile ${toneCls(it.tone)}`}>
                <div className="flex items-center gap-[5px] min-w-0">
                  {it.tone && it.tone !== "neutral" && <span className="agui-metric-dot w-1.5 h-1.5 rounded-full shrink-0 bg-chat-tertiary" aria-hidden="true" />}
                  <span className="text-[11px] font-medium truncate text-chat-secondary">{it.label}</span>
                </div>
                <div className="flex items-baseline gap-1.5 flex-wrap min-w-0 max-w-full">
                  <span className={metricValueClasses(it.value)} title={it.value}>{it.value}</span>
                  {it.delta && <span className="text-[11px] font-medium px-1.5 py-px rounded-full bg-chat-pill text-chat-secondary tabular">{it.delta}</span>}
                </div>
              </div>
            ))}
          </div>
        </section>
      );
    case "step_timeline":
      return (
        <section className={CARD_CLS} aria-label={surface.title || chatPick("Step timeline", "步骤进度")}>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-[13px] font-semibold tracking-[-0.012em] text-chat-text">{surface.title || chatPick("Execution progress", "执行进度")}</div>
            <span className="text-[11px] font-medium text-chat-tertiary tabular">
              {surface.steps.filter((s) => s.status === "done").length}/{surface.steps.length}
            </span>
          </div>
          <ol className="list-none m-0 p-0 flex flex-col">
            {surface.steps.map((st, idx) => {
              const dur = formatDurationMs(st.durationMs);
              const isLast = idx === surface.steps.length - 1;
              const statusLabel = STEP_STATUS_LABELS[st.status] ?? st.status;
              return (
                <li key={st.id} className="flex items-stretch gap-2.5">
                  <div className="flex flex-col items-center w-[18px] shrink-0">
                    <span className={`agui-step-glyph is-${st.status} mt-0`} role="img" aria-label={statusLabel} title={statusLabel}>
                      {st.status === "running" ? <span className="mini-spinner" aria-hidden="true" />
                        : st.status === "done" ? <Check size={10} strokeWidth={2.3} aria-hidden="true" />
                          : st.status === "error" ? <X size={10} strokeWidth={2.3} aria-hidden="true" />
                            : st.status === "skipped" ? <Minus size={10} strokeWidth={2.2} aria-hidden="true" />
                              : <span className="w-[5px] h-[5px] rounded-full bg-chat-tertiary opacity-60" aria-hidden="true" />}
                    </span>
                    {!isLast && <span className={cx("w-[1.5px] flex-1 min-h-3 my-0.5 rounded-sm", st.status === "done" ? "bg-chat-green/35" : "bg-chat-border")} aria-hidden="true" />}
                  </div>
                  <div className={cx("flex-1 min-w-0", !isLast && "pb-2.5")}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={cx("text-[12.5px] font-medium leading-[1.4]", st.status === "error" ? "text-chat-red" : st.status === "pending" || st.status === "skipped" ? "text-chat-secondary" : "text-chat-text")}>
                        {st.label}
                      </span>
                      <span className="inline-flex items-center gap-1.5 shrink-0">
                        <span className={`agui-step-status is-${st.status}`}>{statusLabel}</span>
                        {dur && <span className="text-[11px] whitespace-nowrap shrink-0 text-chat-tertiary tabular">{dur}</span>}
                      </span>
                    </div>
                    {st.detail && <div className="mt-0.5 text-[11.5px] leading-[1.45] break-words text-chat-secondary">{st.detail}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      );
    case "key_value_table":
      return (
        <section className={CARD_CLS} aria-label={surface.title || chatPick("Key-value details", "键值信息")}>
          {surface.title && (
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-[13px] font-semibold text-chat-text">{surface.title}</div>
              <span className="text-[11px] font-medium text-chat-tertiary tabular">{chatPick(`${surface.rows.length} items`, `${surface.rows.length} 项`)}</span>
            </div>
          )}
          <div className="flex flex-col rounded-[10px] border border-chat-border bg-chat-surface overflow-hidden">
            {surface.rows.map((r, i) => <KeyValueRowView key={`${surface.id}-kv-${i}`} row={r} />)}
          </div>
        </section>
      );
    case "assertion_matrix": {
      const pass = surface.items.filter((it) => it.passed === true).length;
      const fail = surface.items.filter((it) => it.passed === false).length;
      const skip = surface.items.length - pass - fail;
      const imgs: LightboxImage[] = [];
      const idxMap = new Map<number, number>();
      surface.items.forEach((it, i) => {
        if (!it.frameUrl) return;
        idxMap.set(i, imgs.length);
        imgs.push({
          src: it.frameUrl, badge: `#${it.index}`, label: it.label, caption: it.reason ?? undefined,
          timestamp: typeof it.videoTimeSec === "number" && Number.isFinite(it.videoTimeSec) ? `${it.videoTimeSec.toFixed(1)}s` : undefined,
        });
      });
      return (
        <section className={CARD_CLS} aria-label={surface.title || chatPick("Assertion matrix", "断言矩阵")}>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-[13px] font-semibold text-chat-text">{surface.title || chatPick("Assertions", "断言核验")}</div>
            <div className="flex gap-[5px] flex-wrap">
              {pass > 0 && <span className="assert-chip is-pass tabular">{chatPick(`Pass ${pass}`, `通过 ${pass}`)}</span>}
              {fail > 0 && <span className="assert-chip is-fail tabular">{chatPick(`Fail ${fail}`, `未通过 ${fail}`)}</span>}
              {skip > 0 && <span className="assert-chip is-skip tabular">{chatPick(`Unreviewed ${skip}`, `未审 ${skip}`)}</span>}
            </div>
          </div>
          {surface.summary && <div className="text-[12px] leading-[1.48] text-chat-secondary">{surface.summary}</div>}
          <div className="flex flex-col gap-1.5">
            {surface.items.map((it, i) => (
              <AssertionMatrixRow key={`${surface.id}-a-${it.index}-${i}`} item={it} onOpenFrame={() => { const t = idxMap.get(i); if (t !== undefined) onOpenLightbox(imgs, t); }} />
            ))}
          </div>
        </section>
      );
    }
    case "screenshot_gallery":
      return <ScreenshotGallerySection surface={surface} onOpenLightbox={onOpenLightbox} />;
    case "callout": {
      const Icon = CALLOUT_ICONS[surface.tone];
      return (
        <section className={`agui-callout is-${surface.tone}`} role={surface.tone === "error" ? "alert" : "status"}>
          <Icon className="agui-callout-icon mt-0.5 shrink-0" size={15} strokeWidth={1.8} aria-hidden="true" />
          <div className="flex-1 min-w-0 flex flex-col gap-[3px]">
            <div className="agui-callout-title text-[13px] font-semibold">{surface.title}</div>
            {surface.body && <div className="text-chat-text"><RichEditorialText text={surface.body} size="sm" /></div>}
          </div>
        </section>
      );
    }
    case "action_chips":
      return (
        <section className="flex flex-col gap-1.5" aria-label={surface.title || chatPick("Quick actions", "快捷操作")}>
          {surface.title && <div className="text-[11.5px] font-medium text-chat-secondary">{surface.title}</div>}
          <div className="flex flex-wrap gap-[7px]">
            {surface.actions.map((act) => (
              <button
                key={act.id} type="button" className={`agui-action-chip ${toneCls(act.tone)}`} title={act.prompt || act.url || act.label}
                onClick={() => {
                  if (act.prompt) {
                    onEditInComposer(act.prompt);
                  } else if (act.url && safeChatUrl(act.url)) {
                    const url = safeChatUrl(transport.resolveMediaUrl(act.url));
                    if (url) transport.shell.openURL(url);
                  }
                }}
              >
                <span>{act.label}</span>
                {!act.prompt && act.url ? <ExternalLink size={11} strokeWidth={1.7} aria-hidden="true" /> : <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />}
              </button>
            ))}
          </div>
        </section>
      );
  }
});

export const AgUiSurfaceList = memo(function AgUiSurfaceList({ surfaces, onEditInComposer }: { surfaces?: AgUiSurface[] | null; onEditInComposer: (text: string) => void }) {
  const normalized = useMemo(() => normalizeAgUiSurfaces(surfaces), [surfaces]);
  const [lb, setLb] = useState<{ images: LightboxImage[]; index: number } | null>(null);
  if (!normalized.length) return null;
  return (
    <div className="flex flex-col gap-2.5 w-full min-w-0">
      {normalized.map((s) => <AgUiSurfaceRenderer key={s.id} surface={s} onEditInComposer={onEditInComposer} onOpenLightbox={(images, index) => setLb({ images, index })} />)}
      {lb && <ImageLightbox images={lb.images} initialIndex={lb.index} onClose={() => setLb(null)} />}
    </div>
  );
});

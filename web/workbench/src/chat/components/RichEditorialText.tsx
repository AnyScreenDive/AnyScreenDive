import { AlertTriangle, Check, CheckCircle2, Copy, Info, Play, X, XCircle } from "lucide-react";
import { Children, isValidElement, memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cx } from "../lib/ui";
import { useHostTransport, type HostTransport } from "../transport";
import { extractReportMeta, trimUrlPunct, type CalloutTone, type ReportMeta } from "./markdownParser";

export type RichTextSegment =
  | { kind: "markdown"; text: string }
  | { kind: "custom"; node: ReactNode; key?: string };

export type RichTextToken =
  | { kind: "text"; value: string }
  | { kind: "report"; url: string; trailing: string }
  | { kind: "emoji"; value: string; tone: "pass" | "fail" | "warn" }
  | { kind: "status"; value: "PASS" | "FAIL" | "INCONCLUSIVE" | "SKIPPED"; tone: "pass" | "fail" | "warn" | "muted" };

export interface RichEditorialTextProps {
  text: string;
  size?: "sm" | "xs" | "md";
  muted?: boolean;
  danger?: boolean;
  emphasizePlaceholders?: boolean;
  richSemantics?: boolean;
  isStreaming?: boolean;
  segmentParser?: (text: string) => readonly RichTextSegment[] | null;
}

const unwrap = <T,>(m: T): T => (typeof m === "function" ? m : ((m as { default?: T })?.default ?? m));
const Markdown = unwrap(ReactMarkdown);
const REMARK_PLUGINS = [unwrap(remarkGfm)];
const SIZE_CLS = {
  md: "text-[14px] leading-[1.56] gap-1.5",
  sm: "text-[13.5px] leading-normal gap-1",
  xs: "text-[12px] leading-[1.45] gap-0.5",
} as const;

const RICH_TEXT_TOKEN_RE =
  /((?<![A-Za-z0-9._-])\/(?:runs|api\/v1\/reports)\/[^\s<>()（）\]]+)|(✅|❌|⚠️|⚠)|(?<![A-Za-z0-9_])(PASS|FAIL|INCONCLUSIVE|SKIPPED)(?![A-Za-z0-9_])/g;

const CALLOUT_ICONS: Record<CalloutTone, typeof Info> = {
  success: CheckCircle2,
  warn: AlertTriangle,
  danger: XCircle,
  info: Info,
};

const CALLOUT_EMOJI_RE = /^(✅|❌|⚠️?|ℹ️?)\s*/;
const CALLOUT_LABEL_RULES: readonly [CalloutTone, RegExp][] = [
  ["success", /^(Pass(?:ed)?|Verified|Succeeded|通过|验收通过|检查通过)\s*[:：]\s*/i],
  ["danger", /^(Fail(?:ed)?|Error|Blocked|失败|报错|阻塞|未通过)\s*[:：]\s*/i],
  ["warn", /^(Warn(?:ing)?|Note|Caveat|Inconclusive|注意|提示|警告|无法判定)\s*[:：]\s*/i],
  ["info", /^(Info|Tip|Summary|Conclusion|说明|结论|摘要)\s*[:：]\s*/i],
];
const REPORT_PREFIX_RE = /^(?:(?:Full\s+|View\s+)?Report|查看报告|完整报告|报告)\s*[:：]?\s*/i;

function matchCalloutLabel(raw: string): { tone: CalloutTone; label: string; rest: string } | null {
  for (const [tone, re] of CALLOUT_LABEL_RULES) {
    const m = re.exec(raw);
    if (m) return { tone, label: m[1]!, rest: raw.slice(m[0].length) };
  }
  return null;
}

function extractParagraphCallout(children: ReactNode): { tone: CalloutTone; label?: string; body: ReactNode[] } | null {
  const arr = Children.toArray(children);
  const first = arr[0];
  if (typeof first === "string") {
    const emoji = CALLOUT_EMOJI_RE.exec(first);
    if (emoji) {
      const tok = emoji[1]!;
      const tone: CalloutTone = tok === "✅" ? "success" : tok === "❌" ? "danger" : tok.startsWith("⚠") ? "warn" : "info";
      const rest = first.slice(emoji[0].length);
      return { tone, body: rest ? [rest, ...arr.slice(1)] : arr.slice(1) };
    }
    const labeled = matchCalloutLabel(first);
    if (labeled) {
      return { tone: labeled.tone, label: labeled.label, body: labeled.rest ? [labeled.rest, ...arr.slice(1)] : arr.slice(1) };
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode }>(first) && first.type === "strong") {
    const strongText = Children.toArray(first.props.children).map((c) => (typeof c === "string" ? c : "")).join("").trim();
    const second = arr[1];
    if (typeof second === "string" && /^\s*[:：]\s*/.test(second)) {
      const labeled = matchCalloutLabel(`${strongText}: `);
      if (labeled) {
        const rest = second.replace(/^\s*[:：]\s*/, "");
        return { tone: labeled.tone, label: strongText.replace(/[:：]$/, ""), body: rest ? [rest, ...arr.slice(2)] : arr.slice(2) };
      }
    } else if (/[:：]$/.test(strongText)) {
      const labeled = matchCalloutLabel(`${strongText} `);
      if (labeled) return { tone: labeled.tone, label: labeled.label, body: arr.slice(1) };
    }
  }
  return null;
}

function extractStandaloneReport(children: ReactNode): ReportMeta | undefined {
  const meaningful = Children.toArray(children).filter((c) => !(typeof c === "string" && !c.trim()));
  if (meaningful.length === 1) {
    const only = meaningful[0];
    if (typeof only === "string") {
      const stripped = only.trim().replace(REPORT_PREFIX_RE, "");
      if (stripped && !/\s/.test(stripped)) return extractReportMeta(stripped);
      return undefined;
    }
    if (isValidElement<{ href?: string; children?: ReactNode }>(only) && typeof only.props.href === "string") {
      const label = typeof only.props.children === "string" ? only.props.children : undefined;
      return extractReportMeta(only.props.href, label);
    }
    return undefined;
  }
  if (meaningful.length === 2 && typeof meaningful[0] === "string" && REPORT_PREFIX_RE.test(meaningful[0].trim())) {
    const second = meaningful[1];
    if (isValidElement<{ href?: string; children?: ReactNode }>(second) && typeof second.props.href === "string") {
      const label = typeof second.props.children === "string" ? second.props.children : undefined;
      return extractReportMeta(second.props.href, label);
    }
  }
  return undefined;
}

function endsWithParagraphBlock(src: string): boolean {
  const trimmed = src.trimEnd();
  if (!trimmed) return false;
  const fences = trimmed.match(/^(?:`{3,}|~{3,})/gm);
  if (fences && fences.length % 2 === 1) return false;
  const blocks = trimmed.split(/\n[ \t]*\n/);
  const lastBlock = blocks[blocks.length - 1]?.trimStart() ?? "";
  if (!lastBlock) return false;
  const nonParaRe = /^(?:#{1,6}\s|```|~~~|\||>|[-*+]\s+|\d+[.)]\s+|(?:[-*_]\s*){3,}$)/;
  if (nonParaRe.test(lastBlock)) return false;
  const lastLine = lastBlock.split("\n").pop()?.trimStart() ?? "";
  return !nonParaRe.test(lastLine);
}

function openReportOrExternal(transport: HostTransport, meta: ReportMeta): void {
  const url = transport.resolveMediaUrl(meta.url);
  if (meta.isLocal) transport.shell.openReport({ runId: meta.runId, url, runDirectoryPath: "" });
  else transport.shell.openExternal(url);
}

export function decorateRichTokens(src: string): RichTextToken[] {
  const out: RichTextToken[] = [];
  RICH_TEXT_TOKEN_RE.lastIndex = 0;
  let cursor = 0;
  let m: RegExpExecArray | null = null;
  while ((m = RICH_TEXT_TOKEN_RE.exec(src)) !== null) {
    if (m.index > cursor) out.push({ kind: "text", value: src.slice(cursor, m.index) });
    if (m[1] !== undefined) {
      const { url, trailing } = trimUrlPunct(m[1]);
      out.push({ kind: "report", url, trailing });
    } else if (m[2] !== undefined) {
      const tone = m[2] === "✅" ? "pass" : m[2] === "❌" ? "fail" : "warn";
      out.push({ kind: "emoji", value: m[2], tone });
    } else if (m[3] !== undefined) {
      const value = m[3] as "PASS" | "FAIL" | "INCONCLUSIVE" | "SKIPPED";
      const tone = value === "PASS" ? "pass" : value === "FAIL" ? "fail" : value === "INCONCLUSIVE" ? "warn" : "muted";
      out.push({ kind: "status", value, tone });
    }
    cursor = m.index + m[0].length;
  }
  if (out.length === 0) return src ? [{ kind: "text", value: src }] : [];
  if (cursor < src.length) out.push({ kind: "text", value: src.slice(cursor) });
  return out;
}

export const InlineReportBtn = ({ meta, label, transport }: { meta: ReportMeta; label: ReactNode; transport: HostTransport }) => (
  <button type="button" className="ed-inline-report" title={meta.url} onClick={() => openReportOrExternal(transport, meta)}>
    <Play size={10} fill="currentColor" aria-hidden="true" />
    <span>{label}</span>
  </button>
);

export const CodeBlockView = memo(function CodeBlockView({ lang, code }: { lang: string; code: string }) {
  const { t } = useTranslation();
  const transport = useHostTransport();
  const [copied, setCopied] = useState(false);
  const onCopy = () => {
    void transport.shell.copyText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className="ed-code-block rounded-[11px] border border-chat-border-strong bg-(--code-bg) overflow-hidden">
      <div className="flex items-center justify-between px-2.5 py-[5px] border-b border-chat-border bg-(--code-head-bg)">
        <span className="font-chat-mono text-[10.5px] font-semibold text-chat-secondary lowercase">{lang || "text"}</span>
        <button
          type="button"
          className={cx(
            "ed-code-copy inline-flex items-center gap-1 border-0 bg-transparent text-chat-secondary text-[11px] font-medium px-1.5 py-0.5 rounded-[5px] cursor-pointer",
            copied && "is-copied text-chat-green",
          )}
          onClick={onCopy}
        >
          {copied ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
          <span>{copied ? t("common.copiedShort", "Copied") : t("common.copy", "Copy")}</span>
        </button>
      </div>
      <pre className="ed-code-pre m-0 px-3 py-2.5 font-chat-mono text-[12px] leading-[1.52] text-chat-text overflow-x-auto select-text">
        <code>{code}</code>
      </pre>
    </div>
  );
});

export const RichEditorialText = memo(function RichEditorialText({
  text, size = "md", muted = false, danger = false, emphasizePlaceholders = false, richSemantics = false, isStreaming = false, segmentParser,
}: RichEditorialTextProps) {
  const { t } = useTranslation();
  const transport = useHostTransport();

  const statusLabels = useMemo<Record<string, string>>(
    () => ({
      PASS: t("chat.verdictPass"),
      FAIL: t("chat.verdictFail"),
      INCONCLUSIVE: t("chat.verdictInconclusive"),
      SKIPPED: t("chat.verdictSkipped"),
    }),
    [t],
  );

  const decorateText = useCallback(
    (src: string, pfx: string): ReactNode => {
      if (!richSemantics) return src;
      const tokens = decorateRichTokens(src);
      if (tokens.length === 0 || (tokens.length === 1 && tokens[0]?.kind === "text")) return src;
      const out: ReactNode[] = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        const key = `${pfx}-${i}`;
        if (tok.kind === "text") {
          out.push(tok.value);
        } else if (tok.kind === "report") {
          const meta = extractReportMeta(tok.url);
          if (meta) out.push(<InlineReportBtn key={key} meta={meta} label={meta.label} transport={transport} />);
          else out.push(tok.url);
          if (tok.trailing) out.push(tok.trailing);
        } else if (tok.kind === "emoji") {
          const Icon = tok.tone === "pass" ? Check : tok.tone === "fail" ? X : AlertTriangle;
          const label = tok.tone === "pass" ? t("chat.verdictPass") : tok.tone === "fail" ? t("chat.verdictFail") : t("common.warning", "Warning");
          out.push(
            <span key={key} className={`ed-status-icon is-${tok.tone}`} role="img" aria-label={label}>
              <Icon size={10} strokeWidth={2.2} />
            </span>,
          );
        } else {
          out.push(
            <span key={key} className={`ed-status-badge is-${tok.tone}`} title={tok.value}>
              {statusLabels[tok.value] ?? tok.value}
            </span>,
          );
        }
      }
      return out;
    },
    [richSemantics, statusLabels, t, transport],
  );

  const decorate = useCallback(
    (node: ReactNode, pfx: string): ReactNode =>
      richSemantics ? Children.map(node, (c, i) => (typeof c === "string" ? decorateText(c, `${pfx}-${i}`) : c)) : node,
    [decorateText, richSemantics],
  );

  const trimmedEnd = text.trimEnd().length;
  const inlineCaretEligible = isStreaming && endsWithParagraphBlock(text);

  const components = useMemo<Components>(() => ({
    h1: ({ children }) => <div className="ed-h1">{decorate(children, "h1")}</div>,
    h2: ({ children }) => <div className="ed-h2">{decorate(children, "h2")}</div>,
    h3: ({ children }) => <div className="ed-h3">{decorate(children, "h3")}</div>,
    h4: ({ children }) => <div className="ed-h4">{decorate(children, "h4")}</div>,
    p: ({ node, children }) => {
      const showCaret = inlineCaretEligible && node?.position?.end.offset != null && node.position.end.offset >= trimmedEnd;
      const caret = showCaret ? <span className="streaming-caret" aria-hidden="true" /> : null;
      if (richSemantics) {
        const report = extractStandaloneReport(children);
        if (report) {
          return (
            <div className="ed-para flex flex-wrap items-center gap-1.5">
              <button type="button" className="ed-report-chip" title={report.url} onClick={() => openReportOrExternal(transport, report)}>
                <span className="w-4 h-4 rounded-full inline-flex items-center justify-center bg-chat-accent-soft text-chat-accent-text shrink-0" aria-hidden="true">
                  <Play size={9} fill="currentColor" />
                </span>
                <span className="truncate">{report.label}</span>
                <span className="text-[10.5px] font-chat-mono text-chat-tertiary truncate max-w-[120px]">{report.runId}</span>
              </button>
              {caret}
            </div>
          );
        }
        const callout = extractParagraphCallout(children);
        if (callout) {
          const CalloutIcon = CALLOUT_ICONS[callout.tone];
          return (
            <div className={`ed-callout is-${callout.tone}`} role={callout.tone === "danger" ? "alert" : "note"}>
              <CalloutIcon size={14} strokeWidth={2} className="ed-callout-icon" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                {callout.label && <span className="ed-callout-label">{callout.label}</span>}
                {decorate(callout.body, "co")}
                {caret}
              </div>
            </div>
          );
        }
      }
      return <div className="ed-para">{decorate(children, "p")}{caret}</div>;
    },
    blockquote: ({ children }) => <blockquote className="ed-blockquote">{children}</blockquote>,
    hr: () => <hr className="ed-hr" />,
    ul: ({ children }) => <ul className="ed-list flex flex-col gap-[5px] m-0 pl-4 list-disc">{children}</ul>,
    ol: ({ children }) => <ol className="ed-list flex flex-col gap-[5px] m-0 pl-5 list-decimal">{children}</ol>,
    li: ({ children }) => <li className="min-w-0">{decorate(children, "li")}</li>,
    table: ({ children }) => (
      <div className="ed-table-wrap w-full max-w-full rounded-[10px] border border-chat-border overflow-x-auto">
        <table className="ed-table tabular">{children}</table>
      </div>
    ),
    th: ({ children, style }) => <th style={style}>{decorate(children, "th")}</th>,
    td: ({ children, style }) => <td style={style}>{decorate(children, "td")}</td>,
    pre: ({ children }) => {
      const child = Children.toArray(children)[0];
      if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
        const match = /language-([^\s]+)/.exec(child.props.className ?? "");
        const raw = String(child.props.children ?? "").replace(/\n$/, "");
        return <CodeBlockView lang={match?.[1] ?? ""} code={raw} />;
      }
      return <CodeBlockView lang="" code={String(children ?? "").replace(/\n$/, "")} />;
    },
    code: ({ children }) => {
      const txt = String(children ?? "");
      const rm = richSemantics ? extractReportMeta(txt) : undefined;
      if (rm) return <InlineReportBtn meta={rm} label={rm.label} transport={transport} />;
      const warn = emphasizePlaceholders && (txt.includes("***") || (txt.startsWith("<") && txt.endsWith(">")));
      return <code className={warn ? "ed-pill ed-pill-warn" : "ed-pill"}>{txt}</code>;
    },
    a: ({ href = "", children }) => {
      const rm = richSemantics ? extractReportMeta(href, typeof children === "string" ? children : undefined) : undefined;
      return rm ? (
        <InlineReportBtn meta={rm} label={children} transport={transport} />
      ) : (
        <a
          href={href}
          className="ed-link"
          title={href}
          onClick={(e) => {
            e.preventDefault();
            transport.shell.openExternal(transport.resolveMediaUrl(href));
          }}
        >
          {children}
        </a>
      );
    },
  }), [decorate, emphasizePlaceholders, inlineCaretEligible, richSemantics, transport, trimmedEnd]);

  const cls = cx(
    "ed-text flex flex-col min-w-0 max-w-full select-text break-words",
    SIZE_CLS[size],
    richSemantics && "ed-rich gap-[9px] leading-[1.62] text-chat-text",
    muted && "text-chat-secondary",
    danger && "text-chat-red",
  );

  const segments = useMemo(() => segmentParser?.(text) ?? null, [segmentParser, text]);

  return (
    <div className={cls}>
      {segments ? (
        segments.map((seg, i) =>
          seg.kind === "custom" ? (
            <div key={seg.key ?? `seg-${i}`} className="min-w-0 max-w-full">{seg.node}</div>
          ) : (
            <Markdown key={`md-${i}`} remarkPlugins={REMARK_PLUGINS} components={components}>{seg.text}</Markdown>
          ),
        )
      ) : (
        <Markdown remarkPlugins={REMARK_PLUGINS} components={components}>{text}</Markdown>
      )}
      {isStreaming && !inlineCaretEligible && (
        <div className="streaming-inline-pill">
          <span className="thinking-pulse-dot" aria-hidden="true" />
          <span>{t("hud.streaming")}</span>
        </div>
      )}
    </div>
  );
});

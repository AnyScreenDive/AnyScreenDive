import { AlertCircle, Check, Copy, Play, X } from "lucide-react";
import { Children, isValidElement, memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cx } from "../lib/ui";
import { useHostTransport, type HostTransport } from "../transport";
import { extractReportMeta, trimUrlPunct, type ReportMeta } from "./markdownParser";

interface RichEditorialTextProps {
  text: string;
  size?: "sm" | "xs" | "md";
  muted?: boolean;
  danger?: boolean;
  emphasizePlaceholders?: boolean;
  richSemantics?: boolean;
  isStreaming?: boolean;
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

function openReportOrExternal(transport: HostTransport, meta: ReportMeta): void {
  const url = transport.resolveMediaUrl(meta.url);
  if (meta.isLocal) transport.shell.openReport({ runId: meta.runId, url, runDirectoryPath: "" });
  else transport.shell.openExternal(url);
}

const InlineReportBtn = ({ meta, label, transport }: { meta: ReportMeta; label: ReactNode; transport: HostTransport }) => (
  <button type="button" className="ed-inline-report" title={meta.url} onClick={() => openReportOrExternal(transport, meta)}>
    <Play size={10} fill="currentColor" aria-hidden="true" />
    <span>{label}</span>
  </button>
);

const CodeBlockView = memo(function CodeBlockView({ lang, code }: { lang: string; code: string }) {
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
  text, size = "md", muted = false, danger = false, emphasizePlaceholders = false, richSemantics = false, isStreaming = false,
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
      const out: ReactNode[] = [];
      RICH_TEXT_TOKEN_RE.lastIndex = 0;
      let cursor = 0;
      let m: RegExpExecArray | null = null;
      let idx = 0;
      while ((m = RICH_TEXT_TOKEN_RE.exec(src)) !== null) {
        if (m.index > cursor) out.push(src.slice(cursor, m.index));
        const key = `${pfx}-${idx++}`;
        if (m[1] !== undefined) {
          const { url, trailing } = trimUrlPunct(m[1]);
          const meta = extractReportMeta(url);
          if (meta) out.push(<InlineReportBtn key={key} meta={meta} label={meta.label} transport={transport} />);
          else out.push(url);
          if (trailing) out.push(trailing);
        } else if (m[2] !== undefined) {
          const tone = m[2] === "✅" ? "pass" : m[2] === "❌" ? "fail" : "warn";
          const Icon = tone === "pass" ? Check : tone === "fail" ? X : AlertCircle;
          const label = tone === "pass" ? t("chat.verdictPass") : tone === "fail" ? t("chat.verdictFail") : t("common.warning", "Warning");
          out.push(
            <span key={key} className={`ed-status-icon is-${tone}`} role="img" aria-label={label}>
              <Icon size={10} strokeWidth={2.2} />
            </span>,
          );
        } else if (m[3] !== undefined) {
          const tone = m[3] === "PASS" ? "pass" : m[3] === "FAIL" ? "fail" : m[3] === "INCONCLUSIVE" ? "warn" : "muted";
          out.push(
            <span key={key} className={`ed-status-badge is-${tone}`} title={m[3]}>
              {statusLabels[m[3]] ?? m[3]}
            </span>,
          );
        }
        cursor = m.index + m[0].length;
      }
      if (idx === 0) return src;
      if (cursor < src.length) out.push(src.slice(cursor));
      return out;
    },
    [richSemantics, statusLabels, t, transport],
  );

  const decorate = useCallback(
    (node: ReactNode, pfx: string): ReactNode =>
      richSemantics ? Children.map(node, (c, i) => (typeof c === "string" ? decorateText(c, `${pfx}-${i}`) : c)) : node,
    [decorateText, richSemantics],
  );

  const components = useMemo<Components>(() => ({
    h1: ({ children }) => <div className="ed-h1">{decorate(children, "h1")}</div>,
    h2: ({ children }) => <div className="ed-h2">{decorate(children, "h2")}</div>,
    h3: ({ children }) => <div className="ed-h3">{decorate(children, "h3")}</div>,
    h4: ({ children }) => <div className="ed-h4">{decorate(children, "h4")}</div>,
    p: ({ children }) => <div className="ed-para">{decorate(children, "p")}</div>,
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
  }), [decorate, emphasizePlaceholders, richSemantics, transport]);

  const cls = cx(
    "ed-text flex flex-col min-w-0 max-w-full select-text break-words",
    SIZE_CLS[size],
    richSemantics && "ed-rich gap-[9px] leading-[1.62] text-chat-text",
    muted && "text-chat-secondary",
    danger && "text-chat-red",
  );

  return (
    <div className={cls}>
      <Markdown remarkPlugins={REMARK_PLUGINS} components={components}>{text}</Markdown>
      {isStreaming && (
        <div className="streaming-inline-pill">
          <span className="thinking-pulse-dot" aria-hidden="true" />
          <span>{t("hud.streaming")}</span>
        </div>
      )}
    </div>
  );
});

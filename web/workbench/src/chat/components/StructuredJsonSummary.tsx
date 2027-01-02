import { Check, ChevronDown, Copy } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";

function formatScalarValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : String(value);
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function humanizeKey(key: string): string {
  const clean = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return clean ? `${clean[0]!.toUpperCase()}${clean.slice(1)}` : key;
}

function resolveVerdictTone(data: Record<string, unknown>): { label: string; cls: string } | null {
  const raw = typeof data.verdict === "string"
    ? data.verdict
    : typeof data.outcome === "string"
      ? data.outcome
      : typeof data.status === "string"
        ? data.status
        : "";
  const token = raw.trim().toLowerCase();
  if (!token) return null;
  if (token === "pass" || token === "passed" || token === "ok" || token === "success") {
    return { label: token.toUpperCase(), cls: "bg-(--green-pill) text-chat-green" };
  }
  if (token === "fail" || token === "failed" || token === "error") {
    return { label: token.toUpperCase(), cls: "bg-(--red-pill) text-chat-red" };
  }
  if (token === "inconclusive" || token === "needs_input" || token === "pending") {
    return { label: token.toUpperCase(), cls: "bg-(--amber-pill-bg) text-(--amber-fg)" };
  }
  return null;
}

export const StructuredJsonSummary = memo(function StructuredJsonSummary({
  data,
}: {
  readonly data: Record<string, unknown>;
}) {
  const { pick } = useChatLang();
  const { shell } = useHostTransport();
  const [rawOpen, setRawOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const pretty = useMemo(() => JSON.stringify(data, null, 2), [data]);
  const entries = useMemo(() => Object.entries(data), [data]);
  const verdict = useMemo(() => resolveVerdictTone(data), [data]);

  const handleCopy = () => {
    void shell.copyText(pretty);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="w-full rounded-[11px] border border-chat-border bg-chat-card overflow-hidden">
      <div className="px-3 py-2 flex items-center justify-between gap-2 border-b border-chat-border bg-chat-surface/70">
        <div className="inline-flex items-center gap-2 min-w-0">
          {verdict && (
            <span className={cx("inline-flex items-center px-1.5 py-px rounded-full text-[10.5px] font-semibold shrink-0", verdict.cls)}>
              {verdict.label}
            </span>
          )}
          <span className="text-[12px] font-semibold text-chat-text truncate">
            {pick("Structured Summary", "结构化结论")}
          </span>
        </div>
        <button
          type="button"
          className={cx("tool-call-copy-btn inline-flex items-center gap-1 shrink-0", copied && "is-copied text-chat-green")}
          onClick={handleCopy}
        >
          {copied ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
          <span>{copied ? pick("Copied", "已复制") : pick("Copy JSON", "复制 JSON")}</span>
        </button>
      </div>

      <dl className="m-0 px-3 py-2 flex flex-col gap-1.5">
        {entries.map(([key, value]) => {
          const isComplex = value !== null && typeof value === "object";
          const display = formatScalarValue(value);
          return (
            <div key={key} className="grid grid-cols-[minmax(88px,30%)_minmax(0,1fr)] gap-2 text-[12.5px] leading-[1.45] items-baseline">
              <dt className="text-chat-tertiary font-medium truncate" title={key}>
                {humanizeKey(key)}
              </dt>
              <dd className={cx("m-0 text-chat-text break-words select-text", isComplex && "font-chat-mono text-[11.5px] text-chat-secondary")}>
                {display}
              </dd>
            </div>
          );
        })}
      </dl>

      <div className="border-t border-chat-border px-3 py-1.5 bg-chat-surface/40">
        <button
          type="button"
          className="inline-flex items-center gap-1 text-[11px] font-medium text-chat-secondary hover:text-chat-text cursor-pointer"
          aria-expanded={rawOpen}
          onClick={() => setRawOpen((v) => !v)}
        >
          <span>{rawOpen ? pick("Hide JSON", "收起 JSON") : pick("Pretty JSON", "查看完整 JSON")}</span>
          <ChevronDown size={11} strokeWidth={1.8} className={cx("transition-transform duration-150", rawOpen && "rotate-180")} aria-hidden="true" />
        </button>
        {rawOpen && (
          <pre className="ed-code-pre m-0 mt-1.5 p-2 rounded-[7px] border border-chat-border bg-(--code-bg) font-chat-mono text-[11px] leading-[1.48] text-chat-text overflow-x-auto max-h-[260px] overflow-y-auto select-text">
            <code>{pretty}</code>
          </pre>
        )}
      </div>
    </div>
  );
});

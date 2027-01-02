import type { ReactNode } from "react";

export interface SettingsExtraSection {
  readonly id: string;
  readonly label: string;
  readonly content: ReactNode;
}

export interface SettingsViewProps {
  readonly embedded?: boolean;
  readonly sectionsBefore?: ReactNode;
  readonly sectionsAfter?: ReactNode;
  readonly extraSections?: ReadonlyArray<SettingsExtraSection>;
  readonly extraStorageRows?: ReactNode;
  readonly runtimeExtra?: ReactNode;
}

export function isBlankOrKnownDefaultBaseUrl(
  current: string,
  options: ReadonlyArray<{ defaultBaseUrl?: string }>,
): boolean {
  const normalized = current.trim().replace(/\/+$/, "");
  if (!normalized) return true;
  return options.some(
    (opt) => (opt.defaultBaseUrl ?? "").trim().replace(/\/+$/, "") === normalized,
  );
}

export const scrollBehavior = (): ScrollBehavior =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : "smooth";

export const fmtBytes = (b?: number) =>
  !b || !Number.isFinite(b) || b <= 0
    ? "0 MB"
    : b < 1048576
      ? `${(b / 1024).toFixed(0)} KB`
      : b < 1073741824
        ? `${(b / 1048576).toFixed(1)} MB`
        : `${(b / 1073741824).toFixed(2)} GB`;

export function SettingsSection({
  id,
  title,
  extra,
  highlighted = false,
  allowOverflow = false,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly extra?: ReactNode;
  readonly highlighted?: boolean;
  readonly allowOverflow?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4">
      <div className="wb-section-head">
        <h2 className="wb-section-title">{title}</h2>
        {extra && <div className="ml-auto flex items-center gap-1.5">{extra}</div>}
      </div>
      <div
        className={`wb-card${highlighted ? " is-highlighted" : ""}${allowOverflow ? " !overflow-visible" : ""}`}
      >
        {children}
      </div>
    </section>
  );
}

export function SettingRow({
  title,
  meta,
  metaClass = "",
  right,
}: {
  readonly title: ReactNode;
  readonly meta?: ReactNode;
  readonly metaClass?: string;
  readonly right?: ReactNode;
}) {
  return (
    <div className="wb-row">
      <div className="wb-row-main">
        {typeof title === "string" ? <div className="wb-row-title">{title}</div> : title}
        {meta && <div className={`wb-row-meta ${metaClass}`}>{meta}</div>}
      </div>
      {right}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ModelChoiceItem } from "../lib/llmCatalog.ts";

export interface ModelComboboxFieldProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly models: ReadonlyArray<ModelChoiceItem>;
  readonly loading: boolean;
  readonly fetchFailed?: boolean;
  readonly onFetchModels: () => void;
  readonly placeholder?: string;
  readonly testId?: string;
  readonly fetchTestId?: string;
  readonly menuTestId?: string;
  readonly disabled?: boolean;
  readonly className?: string;
}

export function ModelComboboxField({
  value,
  onChange,
  models,
  loading,
  fetchFailed = false,
  onFetchModels,
  placeholder,
  testId,
  fetchTestId,
  menuTestId,
  disabled = false,
  className = "",
}: ModelComboboxFieldProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q || models.some((m) => m.id.toLowerCase() === q)) return models;
    const hits = models.filter((m) => m.id.toLowerCase().includes(q));
    return hits.length > 0 ? hits : models;
  }, [models, value]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`flex flex-col gap-1 min-w-0 relative ${className}`}>
      <div className="flex items-center gap-1.5 min-w-0">
        <input
          type="text"
          role="combobox"
          aria-expanded={open && filtered.length > 0}
          autoComplete="off"
          spellCheck={false}
          data-testid={testId}
          disabled={disabled}
          className="wb-input wb-mono flex-1 min-w-0"
          placeholder={placeholder}
          value={value}
          onFocus={() => {
            if (models.length > 0) setOpen(true);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            if (models.length > 0) setOpen(true);
          }}
        />
        <button
          type="button"
          data-testid={fetchTestId}
          disabled={disabled || loading}
          title={t("llm.fetchModels")}
          aria-label={t("llm.fetchModels")}
          className="wb-pill-btn is-icon-only shrink-0 !w-[28px] !h-[28px]"
          onClick={() => {
            onFetchModels();
            if (models.length > 0) setOpen(true);
          }}
        >
          {loading ? <Loader2 size={13} className="wb-spin" /> : <RefreshCw size={12.5} />}
        </button>
      </div>

      {open && filtered.length > 0 && (
        <div
          role="listbox"
          data-testid={menuTestId}
          className="wb-combobox-menu wb-scroll-hidden"
        >
          {filtered.map((item) => {
            const selected = item.id === value.trim();
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`wb-combobox-option${selected ? " is-selected" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange(item.id);
                  setOpen(false);
                }}
              >
                <span className="truncate wb-mono text-[12px] flex-1 min-w-0 text-left">{item.id}</span>
                {item.recommended && (
                  <span className="wb-badge is-orange !py-0 !px-1.5 !text-[10px] shrink-0">
                    ★ {t("llm.recommendedBadge")}
                  </span>
                )}
                {selected && <Check size={12.5} className="text-wb-accent shrink-0" />}
              </button>
            );
          })}
        </div>
      )}

      {fetchFailed && !open && (
        <span className="text-[11px] text-wb-faint leading-tight" data-testid={testId ? `${testId}-manual-hint` : undefined}>
          {t("llm.fetchFailedManualHint")}
        </span>
      )}
    </div>
  );
}

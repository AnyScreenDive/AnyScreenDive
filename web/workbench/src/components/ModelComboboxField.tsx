import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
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

interface MenuPlacement {
  readonly left: number;
  readonly width: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxHeight: number;
  readonly openUpward: boolean;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur && cur !== document.body) {
    const oy = window.getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll") return cur;
    cur = cur.parentElement;
  }
  return null;
}

function computeMenuPlacement(anchor: HTMLElement, container: HTMLElement): MenuPlacement {
  const rect = anchor.getBoundingClientRect();
  const isBody = container === document.body;
  const cRect = isBody
    ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
    : container.getBoundingClientRect();
  const scrollParent = isBody ? null : findScrollParent(anchor);
  const sRect = scrollParent ? scrollParent.getBoundingClientRect() : cRect;
  const margin = 8;
  const gap = 5;
  // Clamp against the inner scroll body (excluding dialog header/footer) so menus never overlap buttons.
  const boundsTop = Math.max(margin, sRect.top + margin);
  const boundsBottom = Math.min(window.innerHeight - margin, sRect.bottom - margin);
  const spaceBelow = Math.max(0, boundsBottom - rect.bottom - gap);
  const spaceAbove = Math.max(0, rect.top - boundsTop - gap);
  const openUpward = spaceBelow < 185 && spaceAbove > spaceBelow;
  if (openUpward) {
    return {
      left: rect.left - cRect.left,
      width: rect.width,
      bottom: cRect.bottom - rect.top + gap,
      maxHeight: Math.min(200, Math.max(96, spaceAbove)),
      openUpward: true,
    };
  }
  return {
    left: rect.left - cRect.left,
    width: rect.width,
    top: rect.bottom - cRect.top + gap,
    maxHeight: Math.min(200, Math.max(96, spaceBelow)),
    openUpward: false,
  };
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
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q || models.some((m) => m.id.toLowerCase() === q)) return models;
    const hits = models.filter((m) => m.id.toLowerCase().includes(q));
    return hits.length > 0 ? hits : models;
  }, [models, value]);

  const updatePlacement = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const container = (rootRef.current?.closest('[role="dialog"]') as HTMLElement | null) ?? document.body;
    setPlacement(computeMenuPlacement(el, container));
  }, []);

  useLayoutEffect(() => {
    if (!open || filtered.length === 0) return;
    updatePlacement();
    const raf = requestAnimationFrame(updatePlacement);
    return () => cancelAnimationFrame(raf);
  }, [open, filtered.length, value, updatePlacement]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    // Capture phase stops Escape from dismissing an enclosing dialog while closing the list.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    const onReposition = () => updatePlacement();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onReposition) : null;
    const dialogEl = rootRef.current?.closest('[role="dialog"]');
    const scrollEl = findScrollParent(inputRef.current);
    const cardEl = rootRef.current?.closest(".wb-llm-group-card");
    if (ro) {
      if (dialogEl) ro.observe(dialogEl);
      if (scrollEl) ro.observe(scrollEl);
      if (cardEl) ro.observe(cardEl);
      if (inputRef.current) ro.observe(inputRef.current);
    }
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updatePlacement]);

  const portalTarget =
    typeof document !== "undefined"
      ? ((rootRef.current?.closest('[role="dialog"]') as HTMLElement | null) ?? document.body)
      : null;

  return (
    <div ref={rootRef} className={`flex flex-col gap-1 min-w-0 relative ${className}`}>
      <div className="flex items-center gap-1.5 min-w-0">
        <input
          ref={inputRef}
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
            if (models.length > 0) {
              updatePlacement();
              setOpen(true);
            }
          }}
          onChange={(e) => {
            onChange(e.target.value);
            if (models.length > 0) {
              updatePlacement();
              setOpen(true);
            }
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
            if (models.length > 0) {
              updatePlacement();
              setOpen(true);
            }
          }}
        >
          {loading ? <Loader2 size={13} className="wb-spin" /> : <RefreshCw size={12.5} />}
        </button>
      </div>

      {open &&
        filtered.length > 0 &&
        placement &&
        portalTarget &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            data-testid={menuTestId}
            data-side={placement.openUpward ? "top" : "bottom"}
            className="wb-combobox-menu wb-scroll-hidden"
            style={{
              left: `${placement.left}px`,
              width: `${placement.width}px`,
              maxHeight: `${placement.maxHeight}px`,
              ...(placement.top !== undefined ? { top: `${placement.top}px` } : {}),
              ...(placement.bottom !== undefined ? { bottom: `${placement.bottom}px` } : {}),
            }}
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
          </div>,
          portalTarget,
        )}

      {fetchFailed && !open && (
        <span
          className="text-[11px] text-wb-faint leading-tight"
          data-testid={testId ? `${testId}-manual-hint` : undefined}
        >
          {t("llm.fetchFailedManualHint")}
        </span>
      )}
    </div>
  );
}

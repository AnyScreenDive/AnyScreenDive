import type * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Select } from "@base-ui/react/select";
import { Switch } from "@base-ui/react/switch";
import { Tabs } from "@base-ui/react/tabs";
import { Tooltip } from "@base-ui/react/tooltip";
import { Check, ChevronDown, X } from "lucide-react";

const cx = (...parts: ReadonlyArray<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

export interface MacSelectOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
}

export function MacSelect({
  value,
  onValueChange,
  options,
  ariaLabel,
  placeholder,
  className,
  disabled = false,
  compact = false,
}: {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly options: readonly MacSelectOption[];
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  readonly className?: string;
  readonly disabled?: boolean;
  readonly compact?: boolean;
}) {
  const activeOption = options.find((o) => o.value === value);
  return (
    <Select.Root
      value={value}
      disabled={disabled}
      items={options.map((o) => ({ value: o.value, label: o.label }))}
      onValueChange={(next) => {
        if (next != null) onValueChange(String(next));
      }}
    >
      <Select.Trigger
        className={cx("wb-mac-select-trigger", compact && "is-compact", className)}
        aria-label={ariaLabel}
        title={activeOption?.label ?? placeholder ?? ariaLabel}
      >
        <Select.Value className="flex-1 min-w-0 truncate text-left" placeholder={placeholder}>
          {(sel: string | null) => options.find((o) => o.value === (sel ?? ""))?.label ?? placeholder ?? sel ?? ""}
        </Select.Value>
        <Select.Icon className="wb-mac-select-icon inline-flex items-center shrink-0 transition-transform text-wb-muted">
          <ChevronDown size={12} strokeWidth={2.2} aria-hidden="true" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner side="bottom" align="start" sideOffset={5} alignItemWithTrigger={false} className="z-[1050] outline-none">
          <Select.Popup className="wb-mac-select-popup">
            <Select.List className="flex flex-col gap-px wb-scroll-hidden">
              {options.map((o) => (
                <Select.Item key={o.value} value={o.value} disabled={o.disabled} className="wb-mac-select-item">
                  <span className="w-3.5 h-3.5 inline-flex items-center justify-center shrink-0" aria-hidden="true">
                    <Select.ItemIndicator className="inline-flex items-center justify-center text-wb-accent">
                      <Check size={12} strokeWidth={2.5} />
                    </Select.ItemIndicator>
                  </span>
                  <span className="flex flex-col min-w-0 flex-1">
                    <Select.ItemText className="font-medium truncate">{o.label}</Select.ItemText>
                    {o.description && <span className="text-[10.5px] truncate opacity-75">{o.description}</span>}
                  </span>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

export interface MacSegmentedOption<T extends string = string> {
  readonly value: T;
  readonly label: React.ReactNode;
  readonly disabled?: boolean;
}

export function MacSegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  ariaLabel,
  className,
}: {
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly options: readonly MacSegmentedOption<T>[];
  readonly ariaLabel?: string;
  readonly className?: string;
}) {
  return (
    <Tabs.Root
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onValueChange(next as T);
      }}
      className="wb-segmented-root"
    >
      <Tabs.List className={cx("wb-segmented", className)} aria-label={ariaLabel}>
        <Tabs.Indicator className="wb-segmented-indicator" />
        {options.map((o) => (
          <Tabs.Tab key={o.value} value={o.value} disabled={o.disabled} className="wb-segmented-tab">
            {o.label}
          </Tabs.Tab>
        ))}
      </Tabs.List>
    </Tabs.Root>
  );
}

export function MacSwitch({
  checked,
  onCheckedChange,
  ariaLabel,
  disabled = false,
}: {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
}) {
  return (
    <Switch.Root
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
      aria-label={ariaLabel}
      className="wb-mac-switch-root"
    >
      <Switch.Thumb className="wb-mac-switch-thumb" />
    </Switch.Root>
  );
}

export function MacTooltipProvider({ delay = 420, children }: { readonly delay?: number; readonly children: React.ReactNode }) {
  return <Tooltip.Provider delay={delay}>{children}</Tooltip.Provider>;
}

export function MacTooltip({ content, children }: { readonly content: string; readonly children: React.ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="top" sideOffset={6} className="z-[1100]">
          <Tooltip.Popup className="wb-mac-tooltip-popup">{content}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function MacDialog({
  open,
  onOpenChange,
  title,
  subtitle,
  closeAriaLabel = "Close",
  maxWidth = 500,
  children,
  footer,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly subtitle?: string;
  readonly closeAriaLabel?: string;
  readonly maxWidth?: number;
  readonly children: React.ReactNode;
  readonly footer?: React.ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="wb-modal-scrim" />
        <div className="fixed inset-0 z-[910] flex items-center justify-center p-4 pointer-events-none">
          <Dialog.Popup className="wb-modal-card" style={{ maxWidth }}>
            <div className="flex items-start justify-between gap-3 px-4 py-3.5 border-b-[0.5px] border-wb-sep shrink-0">
              <div className="min-w-0">
                <Dialog.Title className="m-0 text-[14px] font-semibold tracking-[-0.01em]">{title}</Dialog.Title>
                {subtitle && (
                  <Dialog.Description className="mt-0.5 mb-0 text-[11.5px] text-wb-muted">
                    {subtitle}
                  </Dialog.Description>
                )}
              </div>
              <Dialog.Close className="wb-pill-btn is-icon-only !border-0 !bg-transparent !shadow-none shrink-0" aria-label={closeAriaLabel}>
                <X size={14} />
              </Dialog.Close>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5">{children}</div>
            {footer && (
              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t-[0.5px] border-wb-sep bg-wb-bar shrink-0">
                {footer}
              </div>
            )}
          </Dialog.Popup>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

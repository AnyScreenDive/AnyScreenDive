import { useRef } from "react";
import type * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Menu } from "@base-ui/react/menu";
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
export interface MacSelectProps {
  readonly value: string | null;
  readonly onValueChange: (value: string) => void;
  readonly options: readonly MacSelectOption[];
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  readonly className?: string;
  readonly style?: React.CSSProperties;
  readonly title?: string;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly dataSessionSelect?: boolean;
}

export function MacSelect({
  value,
  onValueChange,
  options,
  ariaLabel,
  placeholder,
  className,
  style,
  title,
  disabled = false,
  compact = false,
  dataSessionSelect = false,
}: MacSelectProps) {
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
        style={style}
        aria-label={ariaLabel}
        title={title ?? activeOption?.label ?? placeholder ?? ariaLabel}
        data-session-select={dataSessionSelect ? "true" : undefined}
        data-value={value ?? ""}
      >
        <Select.Value className="flex-1 min-w-0 truncate text-left" placeholder={placeholder}>
          {(sel: string | null) => options.find((o) => o.value === (sel ?? ""))?.label ?? placeholder ?? sel ?? ""}
        </Select.Value>
        <Select.Icon className="wb-mac-select-icon inline-flex items-center shrink-0 transition-transform text-wb-muted">
          <ChevronDown size={11.5} strokeWidth={2.2} aria-hidden="true" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner side="bottom" align="start" sideOffset={5} alignItemWithTrigger={false} className="z-[1050] outline-none">
          <Select.Popup className="wb-mac-select-popup">
            <Select.List className="flex flex-col gap-px wb-scroll-hidden">
              {options.map((o) => (
                <Select.Item key={o.value} value={o.value} disabled={o.disabled} className="wb-mac-select-item" data-value={o.value}>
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
  readonly title?: string;
  readonly disabled?: boolean;
}

export function MacSegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  ariaLabel,
  className,
  style,
}: {
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly options: readonly MacSegmentedOption<T>[];
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly style?: React.CSSProperties;
}) {
  return (
    <Tabs.Root
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onValueChange(next as T);
      }}
      className="wb-segmented-root"
      style={style}
    >
      <Tabs.List className={cx("wb-segmented", className)} aria-label={ariaLabel}>
        <Tabs.Indicator className="wb-segmented-indicator" />
        {options.map((o) => (
          <Tabs.Tab
            key={o.value}
            value={o.value}
            disabled={o.disabled}
            title={o.title}
            className={cx("wb-segmented-item", value === o.value && "is-active")}
          >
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
  disabled = false,
  ariaLabel,
  title,
  className,
  id,
}: {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly title?: string;
  readonly className?: string;
  readonly id?: string;
}) {
  return (
    <Switch.Root
      id={id}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      title={title}
      className={cx("wb-mac-switch-root", checked && "is-on", className)}
    >
      <Switch.Thumb className="wb-mac-switch-thumb" />
    </Switch.Root>
  );
}

export function MacDialog({
  open,
  onOpenChange,
  title,
  subtitle,
  titleIcon,
  closeAriaLabel = "Close",
  disableDismiss = false,
  maxWidth,
  className,
  children,
  footer,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title?: React.ReactNode;
  readonly subtitle?: React.ReactNode;
  readonly titleIcon?: React.ReactNode;
  readonly closeAriaLabel?: string;
  readonly disableDismiss?: boolean;
  readonly maxWidth?: number;
  readonly className?: string;
  readonly children: React.ReactNode;
  readonly footer?: React.ReactNode;
}) {
  const snapshotRef = useRef({ title, subtitle, titleIcon, children, footer });
  const popupRef = useRef<HTMLDivElement>(null);
  if (open) snapshotRef.current = { title, subtitle, titleIcon, children, footer };
  const snap = open ? { title, subtitle, titleIcon, children, footer } : snapshotRef.current;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && disableDismiss) return;
        onOpenChange(next);
      }}
      disablePointerDismissal={disableDismiss}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="wb-modal-scrim" />
        <Dialog.Viewport className="fixed inset-0 z-[901] flex items-center justify-center p-5 pointer-events-none">
          <Dialog.Popup
            ref={popupRef}
            initialFocus={popupRef}
            className={cx("wb-modal-card outline-none", className)}
            style={maxWidth ? { maxWidth } : undefined}
          >
            {snap.title !== undefined && (
              <div className="wb-page-header min-h-[46px] px-4 py-2.5 items-start">
                {snap.titleIcon}
                <div className="min-w-0 flex-1">
                  <Dialog.Title className="wb-page-title">{snap.title}</Dialog.Title>
                  {snap.subtitle && (
                    <Dialog.Description className="mt-0.5 mb-0 text-[11.5px] text-wb-muted">
                      {snap.subtitle}
                    </Dialog.Description>
                  )}
                </div>
                <Dialog.Close className="wb-pill-btn is-icon-only ml-auto" disabled={disableDismiss} aria-label={closeAriaLabel}>
                  <X size={13} />
                </Dialog.Close>
              </div>
            )}
            <div className={snap.footer ? "flex-1 min-h-0 overflow-y-auto px-4 py-3.5" : "contents"}>{snap.children}</div>
            {snap.footer && (
              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t-[0.5px] border-wb-sep bg-wb-bar shrink-0">
                {snap.footer}
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export const MacTabs = MacSegmentedControl;

export function MacBadge({
  tone = "neutral",
  className,
  children,
}: {
  readonly tone?: "neutral" | "accent" | "green" | "red" | "orange" | "purple";
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  return <span className={cx("wb-badge", `is-${tone}`, className)}>{children}</span>;
}

export function MacButton({
  variant = "default",
  compact = false,
  className,
  type = "button",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly variant?: "default" | "primary" | "danger";
  readonly compact?: boolean;
}) {
  return (
    <button
      type={type}
      className={cx(
        "wb-pill-btn",
        compact && "is-compact",
        variant === "primary" && "is-primary",
        variant === "danger" && "is-danger",
        className,
      )}
      {...rest}
    />
  );
}

export function MacIconButton({
  danger = false,
  className,
  type = "button",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { readonly danger?: boolean }) {
  return <button type={type} className={cx("wb-pill-btn is-icon-only", danger && "is-danger", className)} {...rest} />;
}

export function MacCard({ className, children }: { readonly className?: string; readonly children: React.ReactNode }) {
  return <div className={cx("wb-card", className)}>{children}</div>;
}

export type MacMenuItemSpec =
  | { readonly type: "separator"; readonly id: string }
  | {
      readonly type?: "item";
      readonly id: string;
      readonly label: string;
      readonly description?: string;
      readonly icon?: React.ReactNode;
      readonly disabled?: boolean;
      readonly danger?: boolean;
      readonly onSelect: () => void;
    };

export function MacMenu({
  trigger,
  triggerClassName = "wb-pill-btn is-compact",
  triggerTitle,
  triggerAriaLabel,
  disabled = false,
  align = "end",
  sideOffset = 5,
  items,
}: {
  readonly trigger: React.ReactNode;
  readonly triggerClassName?: string;
  readonly triggerTitle?: string;
  readonly triggerAriaLabel?: string;
  readonly disabled?: boolean;
  readonly align?: "start" | "center" | "end";
  readonly sideOffset?: number;
  readonly items: readonly MacMenuItemSpec[];
}) {
  return (
    <Menu.Root>
      <Menu.Trigger className={triggerClassName} disabled={disabled} title={triggerTitle} aria-label={triggerAriaLabel}>
        {trigger}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align={align} sideOffset={sideOffset} className="z-[1050] outline-none">
          <Menu.Popup className="wb-mac-menu-popup wb-scroll-hidden">
            {items.map((item) =>
              item.type === "separator" ? (
                <Menu.Separator key={item.id} className="h-[0.5px] my-1 mx-1.5 bg-wb-sep" />
              ) : (
                <Menu.Item
                  key={item.id}
                  disabled={item.disabled}
                  className={cx("wb-mac-menu-item", item.danger && "is-danger")}
                  onClick={() => item.onSelect()}
                >
                  {item.icon && <span className="inline-flex items-center justify-center w-3.5 shrink-0 opacity-75">{item.icon}</span>}
                  <span className="flex flex-col min-w-0 flex-1">
                    <span className="font-medium truncate">{item.label}</span>
                    {item.description && <span className="text-[10.5px] truncate opacity-75">{item.description}</span>}
                  </span>
                </Menu.Item>
              ),
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function MacTooltipProvider({ delay = 420, children }: { readonly delay?: number; readonly children: React.ReactNode }) {
  return (
    <Tooltip.Provider delay={delay} closeDelay={0} timeout={360}>
      {children}
    </Tooltip.Provider>
  );
}

export function MacTooltip({
  content,
  side = "bottom",
  sideOffset = 6,
  disabled = false,
  children,
}: {
  readonly content: React.ReactNode;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly sideOffset?: number;
  readonly disabled?: boolean;
  readonly children: React.ReactElement;
}) {
  if (disabled || !content) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={sideOffset} className="z-[1100] pointer-events-none">
          <Tooltip.Popup className="wb-mac-tooltip-popup">{content}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

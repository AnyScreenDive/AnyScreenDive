import { useEffect, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { ArrowUpRight, Check, ChevronDown, Eye, MessageSquare, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import type { ChatSessionSummaryDTO } from "../store/types.ts";
import { MacSegmentedControl } from "./ui/MacPrimitives.tsx";

const PLATFORM_META: Record<string, { readonly labelKey: string; readonly fallback: string; readonly cls: string }> = {
  android: { labelKey: "devices.platformAndroid", fallback: "Android", cls: "is-green" },
  ios: { labelKey: "devices.platformIos", fallback: "iOS", cls: "is-purple" },
  harmony: { labelKey: "devices.platformHarmony", fallback: "HarmonyOS", cls: "is-orange" },
  web: { labelKey: "devices.platformWeb", fallback: "Web", cls: "is-accent" },
  desktop: { labelKey: "devices.platformDesktop", fallback: "Desktop", cls: "is-neutral" },
};

export function getPlatformBadge(
  platform: string | undefined,
  t: (key: string, fallback: string) => string,
): { readonly label: string; readonly cls: string } {
  const key = (platform ?? "").trim().toLowerCase();
  const entry = PLATFORM_META[key];
  if (entry) return { label: t(entry.labelKey, entry.fallback), cls: entry.cls };
  return { label: platform?.trim() || t("common.unknown", "Unknown"), cls: "is-neutral" };
}

const GENERIC_SESSION_ID_RE = /^(?:sess-[0-9a-f-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function formatSessionTitle(rawTitle: string | undefined, sessionId: string, fallback: string): string {
  const trimmed = rawTitle?.trim() ?? "";
  if (!trimmed || trimmed === sessionId || GENERIC_SESSION_ID_RE.test(trimmed)) return fallback;
  return trimmed;
}

export function formatShortDeviceId(raw?: string | null): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  if (s.length <= 14) return s;
  return `…${s.slice(-8)}`;
}

function toEpochMs(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function formatRelativeTime(
  value: string | number | undefined,
  t: (key: string, optionsOrDefault: string | Record<string, unknown>, fallback?: string) => string,
): string {
  const ms = toEpochMs(value);
  if (ms === null) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return t("sessions.justNow", "Just now");
  const min = Math.floor(sec / 60);
  if (min < 60) return t("sessions.minutesAgo", { count: min, defaultValue: `${min}m ago` });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t("sessions.hoursAgo", { count: hr, defaultValue: `${hr}h ago` });
  const day = Math.floor(hr / 24);
  if (day < 7) return t("sessions.daysAgo", { count: day, defaultValue: `${day}d ago` });
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export type SessionDrawerItem = ChatSessionSummaryDTO & {
  readonly updatedAtMs?: number;
  readonly isRunning?: boolean;
};

export interface SessionDrawerPopoverProps {
  readonly currentPluginId: string;
  readonly currentDeviceId: string;
  readonly sessions: readonly SessionDrawerItem[];
  readonly activeSessionId: string;
  readonly onSwitchSession: (sessionId: string) => void;
  readonly onOpenHistory: (sessionId?: string) => void;
  readonly loadAllSessions?: () => Promise<readonly SessionDrawerItem[]>;
  readonly isItemReadOnly?: (item: SessionDrawerItem) => boolean;
}

export function SessionDrawerPopover({
  currentPluginId,
  currentDeviceId,
  sessions,
  activeSessionId,
  onSwitchSession,
  onOpenHistory,
  loadAllSessions,
  isItemReadOnly,
}: SessionDrawerPopoverProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"device" | "all">("device");
  const [query, setQuery] = useState("");
  const [globalItems, setGlobalItems] = useState<SessionDrawerItem[]>([]);
  const [loadingGlobal, setLoadingGlobal] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || scope !== "all") return;
    let cancelled = false;
    setLoadingGlobal(true);
    setGlobalError(null);
    const loader = loadAllSessions ?? (() => coreApi.listSessions({ limit: 500 }) as Promise<readonly SessionDrawerItem[]>);
    void loader()
      .then((res) => {
        if (!cancelled) setGlobalItems([...res]);
      })
      .catch((err) => {
        if (!cancelled) {
          setGlobalError(err instanceof Error ? err.message : t("chat.historyLoadFailed", "Failed to load sessions"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingGlobal(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, scope, loadAllSessions, t]);

  const activeObj = activeSessionId ? sessions.find((s) => s.sessionId === activeSessionId) : undefined;
  const triggerLabel = activeSessionId
    ? formatSessionTitle(activeObj?.title, activeSessionId, t("chat.newSession", "New session"))
    : t("sessions.drawerTrigger", "Sessions");
  const q = query.trim().toLowerCase();

  const matchesQuery = (s: SessionDrawerItem) =>
    !q ||
    `${s.title} ${s.sessionId} ${s.pluginId ?? ""} ${s.deviceId ?? ""} ${s.platform ?? ""}`
      .toLowerCase()
      .includes(q);

  const deviceList = sessions.filter(matchesQuery);
  const allList = globalItems.filter(matchesQuery);

  const tr = (key: string, optionsOrDefault: string | Record<string, unknown>) =>
    typeof optionsOrDefault === "string" ? t(key, optionsOrDefault) : t(key, optionsOrDefault);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className="wb-mac-select-trigger is-compact wb-session-select-trigger shrink"
        data-session-select="true"
        data-value={activeSessionId}
        aria-label={t("sessions.switchAria", "Switch session")}
        title={triggerLabel}
      >
        <MessageSquare size={12} strokeWidth={1.8} className="shrink-0 text-wb-muted" aria-hidden="true" />
        <span className="flex-1 min-w-0 truncate text-left">{triggerLabel}</span>
        <span className="wb-mac-select-icon inline-flex items-center shrink-0 transition-transform text-wb-muted">
          <ChevronDown size={11.5} strokeWidth={2.2} aria-hidden="true" />
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[1060] outline-none">
          <Popover.Popup
            className="w-[336px] max-w-[calc(100vw-24px)] flex flex-col rounded-[11px] overflow-hidden text-wb-text border-[0.75px] border-wb-pill-border outline-none"
            aria-label={t("sessions.drawerTitle", "Sessions and history")}
            style={{
              backgroundColor: "var(--wb-popover-bg)",
              boxShadow: "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-popover)",
            }}
          >
          <div className="flex flex-col gap-2 p-2.5 border-b-[0.5px] border-wb-sep bg-wb-subtle">
            <MacSegmentedControl<"device" | "all">
              value={scope}
              onValueChange={setScope}
              ariaLabel={t("sessions.scopeAria", "Session scope")}
              options={[
                { value: "device", label: t("sessions.scopeDevice", "Current Device") },
                { value: "all", label: t("sessions.scopeAll", "All History") },
              ]}
            />
            <div className="relative">
              <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-wb-faint" />
              <input
                className="wb-input !h-[26px] !pl-7 !pr-7"
                placeholder={t("sessions.searchPlaceholder", "Search title, device, or ID…")}
                aria-label={t("sessions.searchPlaceholder", "Search title, device, or ID…")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="appearance-none border-0 bg-transparent p-0.5 text-wb-faint hover:text-wb-text absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer"
                  aria-label={t("sessions.clearSearch", "Clear search")}
                  onClick={() => setQuery("")}
                >
                  <X size={11.5} />
                </button>
              )}
            </div>
          </div>

          <div className="wb-scroll-hidden max-h-[310px] overflow-y-auto p-1.5 flex flex-col gap-0.5 bg-wb-card">
            {scope === "device" ? (
              deviceList.length === 0 ? (
                <div className="px-3 py-5 text-center text-[12px] text-wb-muted">
                  {t("sessions.emptyDevice", "No matching sessions on this device.")}
                </div>
              ) : (
                deviceList.map((s) => {
                  const sid = s.sessionId;
                  const isActive = Boolean(activeSessionId && sid === activeSessionId);
                  const isRunning = Boolean(s.isRunning || s.status === "running");
                  const relTime = formatRelativeTime(s.updatedAt ?? s.updatedAtMs, tr);
                  return (
                    <button
                      key={sid}
                      type="button"
                      className={`appearance-none w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-[7px] border-0 cursor-pointer transition-colors ${
                        isActive ? "bg-wb-accent-soft" : "bg-transparent hover:bg-wb-hover"
                      }`}
                      onClick={() => {
                        setOpen(false);
                        onSwitchSession(sid);
                      }}
                    >
                      <span className="w-3.5 h-3.5 inline-flex items-center justify-center shrink-0 text-wb-accent">
                        {isActive ? (
                          <Check size={12} strokeWidth={2.4} />
                        ) : isRunning ? (
                          <span className="w-1.5 h-1.5 rounded-full bg-wb-green" />
                        ) : null}
                      </span>
                      <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                        <span className="text-[12px] font-medium text-wb-text truncate">
                          {formatSessionTitle(s.title, sid, t("chat.newSession", "New session"))}
                        </span>
                        <span className="flex items-center gap-1.5 text-[10.5px] text-wb-faint wb-tabular">
                          {typeof s.messageCount === "number" && (
                            <span>{t("sessions.messageCount", { count: s.messageCount, defaultValue: `${s.messageCount} msgs` })}</span>
                          )}
                          {relTime && <span>{relTime}</span>}
                        </span>
                      </span>
                    </button>
                  );
                })
              )
            ) : loadingGlobal && allList.length === 0 ? (
              <div className="px-3 py-5 text-center text-[12px] text-wb-muted">
                {t("common.loading", "Loading…")}
              </div>
            ) : globalError ? (
              <div className="px-3 py-5 text-center text-[12px] text-wb-red">{globalError}</div>
            ) : allList.length === 0 ? (
              <div className="px-3 py-5 text-center text-[12px] text-wb-muted">
                {t("sessions.emptyAll", "No matching sessions found.")}
              </div>
            ) : (
              allList.map((item) => {
                const isActive = Boolean(activeSessionId && item.sessionId === activeSessionId);
                const isReadOnly = isItemReadOnly
                  ? isItemReadOnly(item)
                  : item.pluginId !== currentPluginId || item.deviceId !== currentDeviceId;
                const isRunning = Boolean(item.isRunning || item.status === "running");
                const pm = getPlatformBadge(item.platform, (k, fb) => t(k, fb));
                const shortId = formatShortDeviceId(item.deviceId);
                const relTime = formatRelativeTime(item.updatedAt ?? item.updatedAtMs, tr);
                return (
                  <button
                    key={item.sessionId}
                    type="button"
                    className={`appearance-none w-full text-left flex items-start gap-2 px-2 py-1.5 rounded-[7px] border-0 cursor-pointer transition-colors ${
                      isActive ? "bg-wb-accent-soft" : "bg-transparent hover:bg-wb-hover"
                    }`}
                    onClick={() => {
                      setOpen(false);
                      if (isReadOnly) onOpenHistory(item.sessionId);
                      else onSwitchSession(item.sessionId);
                    }}
                  >
                    <span className="w-3.5 h-3.5 mt-0.5 inline-flex items-center justify-center shrink-0 text-wb-accent">
                      {isActive ? (
                        <Check size={12} strokeWidth={2.4} />
                      ) : isRunning ? (
                        <span className="w-1.5 h-1.5 rounded-full bg-wb-green" />
                      ) : null}
                    </span>
                    <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[12px] font-medium text-wb-text truncate flex-1 min-w-0">
                          {formatSessionTitle(item.title, item.sessionId, t("chat.newSession", "New session"))}
                        </span>
                        {isReadOnly && (
                          <span className="wb-badge is-orange shrink-0">
                            <Eye size={9.5} />
                            {t("sessions.readOnly", "Read-only")}
                          </span>
                        )}
                      </span>
                      <span className="flex items-center gap-1.5 text-[10.5px] text-wb-faint wb-tabular min-w-0">
                        <span className={`wb-badge ${pm.cls} !py-0 !px-1.5 !text-[10px] shrink-0`}>
                          {pm.label}
                        </span>
                        {shortId && <span className="wb-mono truncate opacity-75">{shortId}</span>}
                        {relTime && <span className="ml-auto shrink-0">{relTime}</span>}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="p-1.5 border-t-[0.5px] border-wb-sep bg-wb-subtle">
            <button
              type="button"
              className="appearance-none w-full flex items-center justify-between px-2.5 py-1.5 rounded-[7px] border-0 bg-transparent hover:bg-wb-hover text-[12px] font-medium text-wb-accent-text cursor-pointer transition-colors"
              onClick={() => {
                setOpen(false);
                onOpenHistory();
              }}
            >
              <span>{t("sessions.manageAll", "Manage all sessions")}</span>
              <ArrowUpRight size={13} />
            </button>
          </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

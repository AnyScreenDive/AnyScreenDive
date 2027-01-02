import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, CheckCircle2, Copy, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { copyTextSafely } from "../lib/clipboard.ts";
import { ProfileAvatarBadge } from "./ProfileAvatarBadge.tsx";
import { MacSegmentedControl } from "./ui/MacPrimitives.tsx";

export interface PluginProfileDTO {
  readonly id: string;
  readonly name: string;
  readonly subtitle?: string;
  readonly avatarDataUrl?: string;
  readonly source: "builtin" | "host" | "imported";
  readonly editable?: boolean;
  readonly deletable?: boolean;
  readonly defaultConfig?: Readonly<Record<string, unknown>>;
  readonly updatedAt?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface ProfileFieldOptionDTO {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export function formatProfileDisplayName(
  profile: PluginProfileDTO,
  t: (key: string, defaultValue: string) => string,
): string {
  if (profile.source === "builtin" && profile.name === "Blank") {
    return t("profiles.builtinBlankLabel", "Blank");
  }
  return profile.name;
}

export function formatProfileSummary(profile: PluginProfileDTO): string {
  const cfg = profile.defaultConfig;
  const parts: string[] = [];
  if (cfg && typeof cfg.viewportWidth === "number" && typeof cfg.viewportHeight === "number") {
    parts.push(`${cfg.viewportWidth}×${cfg.viewportHeight}`);
  }
  if (cfg && typeof cfg.initialUrl === "string" && cfg.initialUrl.trim() && cfg.initialUrl !== "about:blank") {
    parts.push(cfg.initialUrl.trim());
  }
  const sourceHost = typeof profile.meta?.sourceHost === "string" ? profile.meta.sourceHost.trim() : "";
  if (sourceHost) parts.unshift(sourceHost);
  return parts.join(" · ");
}

export function getProfileCookieCount(profile: PluginProfileDTO): number | null {
  const n = Number(profile.meta?.cookieCount);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function ProfileSelectGrid({
  profiles,
  selectedProfileId,
  loading,
  deletingId,
  onSelect,
  onOpenImport,
  onDelete,
}: {
  readonly profiles: readonly PluginProfileDTO[];
  readonly selectedProfileId: string | null;
  readonly loading: boolean;
  readonly deletingId: string | null;
  readonly onSelect: (profileId: string | null) => void;
  readonly onOpenImport: () => void;
  readonly onDelete: (profileId: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-wb-text">{t("profiles.selectTitle", "Profile")}</span>
        <button
          type="button"
          className="wb-pill-btn is-compact active:scale-[0.97]"
          onClick={onOpenImport}
        >
          <Plus size={11.5} />
          <span>{t("profiles.importBtn", "Import Profile")}</span>
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {loading ? (
          <div className="col-span-2 flex items-center justify-center rounded-[10px] border border-wb-sep bg-wb-subtle/30 px-2.5 py-3 text-[11.5px] text-wb-muted">
            {t("common.loading", "Loading…")}
          </div>
        ) : (
          profiles.map((prof) => {
            const active = selectedProfileId === prof.id;
            const displayName = formatProfileDisplayName(prof, t);
            const count = getProfileCookieCount(prof);
            const sourceLabel =
              prof.source === "builtin"
                ? t("profiles.sourceBuiltin", "Built-in")
                : prof.source === "host"
                  ? t("profiles.sourceHost", "Host")
                  : t("profiles.sourceImported", "Imported");
            const summary = formatProfileSummary(prof);
            return (
              <div
                key={prof.id}
                className={`group relative flex items-center gap-2.5 px-2.5 py-2 rounded-[10px] border transition-[transform,background-color,border-color] duration-150 ${
                  active
                    ? "border-wb-accent bg-wb-accent-soft/60 ring-1 ring-wb-accent/25"
                    : "border-wb-sep bg-wb-card hover:bg-wb-hover"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelect(prof.id)}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left border-0 bg-transparent p-0 cursor-pointer active:scale-[0.98]"
                >
                  {prof.source === "builtin" ? (
                    <span className="w-7 h-7 rounded-full inline-flex items-center justify-center bg-wb-subtle border-[0.5px] border-wb-sep text-wb-muted shrink-0">
                      <Plus size={13} />
                    </span>
                  ) : (
                    <ProfileAvatarBadge name={displayName} avatarDataUrl={prof.avatarDataUrl} size={28} />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12px] font-medium text-wb-text truncate">{displayName}</span>
                    <span className="block text-[10.5px] text-wb-muted wb-tabular truncate">
                      {count !== null
                        ? `${sourceLabel} · ${t("profiles.cookieCount", { count })}`
                        : summary
                          ? `${sourceLabel} · ${summary}`
                          : sourceLabel}
                    </span>
                  </span>
                </button>
                {prof.deletable && (
                  <button
                    type="button"
                    disabled={deletingId === prof.id}
                    aria-label={t("common.remove", "Remove")}
                    onClick={() => onDelete(prof.id)}
                    className="appearance-none border-0 bg-transparent p-1 rounded-md text-wb-muted hover:text-wb-red hover:bg-wb-red-soft cursor-pointer opacity-70 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity duration-150 shrink-0"
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

type ImportMode = "push" | "direct";
type PushOsFamily = "unix" | "windows";

interface PushTicketState {
  readonly ticketId: string;
  readonly commands: { readonly shell: string; readonly powershell: string };
  readonly status: "pending" | "completed" | "expired";
  readonly completion?: {
    readonly profiles: readonly PluginProfileDTO[];
    readonly importedCount: number;
    readonly skippedCount: number;
    readonly sourceHost: string;
  };
}

export function ProfileImportPanel({
  pluginId,
  onBack,
  onProfilesImported,
  onDirectStateChange,
}: {
  readonly pluginId: string;
  readonly onBack: () => void;
  readonly onProfilesImported: (saved: readonly PluginProfileDTO[], autoReturn: boolean) => void;
  readonly onDirectStateChange?: (state: { active: boolean; canSubmit: boolean; busy: boolean }) => void;
}) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<ImportMode>("push");
  const [osFamily, setOsFamily] = useState<PushOsFamily>(() =>
    typeof navigator !== "undefined" && /win/i.test(navigator.platform) ? "windows" : "unix",
  );
  const [ticket, setTicket] = useState<PushTicketState | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [profileName, setProfileName] = useState("");
  const [rawText, setRawText] = useState("");
  const pollRef = useRef<number | null>(null);

  const encPlugin = encodeURIComponent(pluginId);

  const clearPoll = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const issueTicket = useCallback(async () => {
    setBusyKey("ticket");
    setErrorMsg(null);
    setCopied(false);
    try {
      const res = await fetch(`/api/v1/plugins/${encPlugin}/profiles/push-ticket`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = (await res.json()) as {
        ok?: boolean;
        ticketId?: string;
        commands?: { shell: string; powershell: string };
        error?: string;
      };
      if (!res.ok || !data.ok || !data.ticketId || !data.commands) {
        throw new Error(data.error || t("profiles.ticketFailed", "Failed to create push command"));
      }
      setTicket({ ticketId: data.ticketId, commands: data.commands, status: "pending" });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }, [encPlugin, t]);

  useEffect(() => {
    if (mode === "push" && !ticket) {
      void issueTicket();
    }
  }, [mode, ticket, issueTicket]);

  useEffect(() => {
    clearPoll();
    if (mode !== "push" || !ticket || ticket.status !== "pending") return;
    pollRef.current = window.setInterval(() => {
      void fetch(`/api/v1/plugins/${encPlugin}/profiles/push-ticket/${encodeURIComponent(ticket.ticketId)}`, {
        credentials: "same-origin",
      })
        .then((r) => r.json())
        .then((d: { state?: string; completion?: PushTicketState["completion"] }) => {
          if (d.state === "completed" && d.completion) {
            clearPoll();
            setTicket((prev) => (prev ? { ...prev, status: "completed", completion: d.completion } : prev));
            onProfilesImported(d.completion.profiles, false);
          } else if (d.state === "expired" || d.state === "not_found") {
            clearPoll();
            setTicket((prev) => (prev ? { ...prev, status: "expired" } : prev));
          }
        })
        .catch(() => {});
    }, 1500);
    return clearPoll;
  }, [mode, ticket, encPlugin, onProfilesImported, clearPoll]);

  useEffect(() => {
    onDirectStateChange?.({
      active: mode === "direct",
      canSubmit: Boolean(rawText.trim()),
      busy: busyKey === "direct",
    });
  }, [mode, rawText, busyKey, onDirectStateChange]);

  const activeCmd = ticket ? (osFamily === "windows" ? ticket.commands.powershell : ticket.commands.shell) : "";
  const copyCommand = async () => {
    if (!activeCmd) return;
    const copiedOk = await copyTextSafely(activeCmd);
    if (copiedOk) {
      setCopied(true);
      setErrorMsg(null);
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      setErrorMsg(t("common.copyFailed", "Copy failed — select text manually"));
    }
  };

  const handleSaveDirect = async () => {
    if (!rawText.trim() || busyKey === "direct") return;
    setBusyKey("direct");
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/v1/plugins/${encPlugin}/profiles/import`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(profileName.trim() ? { name: profileName.trim() } : {}),
          rawText,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; profiles?: PluginProfileDTO[]; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || t("profiles.importFailed", "Failed to save profile"));
      }
      setRawText("");
      setProfileName("");
      onProfilesImported(Array.isArray(data.profiles) ? data.profiles : [], true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="flex flex-col gap-3.5 min-h-[268px]">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="wb-pill-btn is-compact active:scale-[0.97]"
          onClick={onBack}
        >
          <ArrowLeft size={12} />
          <span>{t("profiles.backToCreate", "Back")}</span>
        </button>
        <span className="text-[12.5px] font-semibold text-wb-text truncate">
          {t("profiles.importPanelTitle", "Import Persistent Profile")}
        </span>
      </div>

      <MacSegmentedControl
        value={mode}
        onValueChange={(next) => {
          setMode(next);
          setErrorMsg(null);
        }}
        ariaLabel={t("profiles.importPanelTitle", "Import Persistent Profile")}
        className="w-full"
        options={[
          { value: "push", label: t("profiles.tabPush", "From My Computer") },
          { value: "direct", label: t("profiles.tabDirect", "Direct Import") },
        ]}
      />

      {errorMsg && (
        <div role="alert" className="px-3 py-2 rounded-[9px] text-[12px] bg-wb-red-soft border-[0.5px] border-wb-red-border text-wb-red">
          {errorMsg}
        </div>
      )}

      {mode === "push" ? (
        <div className="flex flex-col gap-3 flex-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="inline-flex items-center gap-1.5">
              {(["unix", "windows"] as const).map((fam) => (
                <button
                  key={fam}
                  type="button"
                  onClick={() => setOsFamily(fam)}
                  className={`wb-pill-btn is-compact active:scale-[0.97] ${
                    osFamily === fam ? "!bg-wb-accent-soft !border-wb-accent-border !text-wb-accent-text" : ""
                  }`}
                >
                  {fam === "unix" ? "macOS / Linux" : "Windows"}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="wb-pill-btn is-compact active:scale-[0.97]"
              disabled={busyKey === "ticket"}
              onClick={() => void issueTicket()}
            >
              <RefreshCw size={11.5} className={busyKey === "ticket" ? "animate-spin" : undefined} />
              <span>{t("profiles.regenerate", "New command")}</span>
            </button>
          </div>

          <p className="m-0 text-[11.5px] text-wb-muted leading-relaxed">
            {t(
              "profiles.pushHint",
              "Run this one command in your terminal. No CLI install needed — each Chrome profile (name, avatar, and cookies) is saved persistently over verified HTTPS.",
            )}
          </p>

          {ticket?.status === "completed" && ticket.completion ? (
            <div className="rounded-[11px] border-[0.5px] border-wb-green/35 bg-wb-green/10 px-3.5 py-3 flex flex-col gap-2.5">
              <div className="flex items-start gap-2.5">
                <CheckCircle2 size={16} className="text-wb-green shrink-0 mt-0.5" />
                <div className="min-w-0 text-[12px] leading-relaxed text-wb-text">
                  <div className="font-semibold">{t("profiles.pushSuccessTitle", "Profiles saved")}</div>
                  <div className="text-wb-muted wb-tabular">
                    {t("profiles.pushDone", {
                      profiles: ticket.completion.profiles.length,
                      imported: ticket.completion.importedCount,
                      skipped: ticket.completion.skippedCount,
                    })}
                  </div>
                </div>
              </div>
              {ticket.completion.profiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pl-6">
                  {ticket.completion.profiles.map((p) => {
                    const count = getProfileCookieCount(p);
                    return (
                      <span
                        key={p.id}
                        className="inline-flex items-center gap-1.5 pl-1 pr-2 py-0.5 rounded-full bg-wb-card border-[0.5px] border-wb-sep text-[11px] text-wb-text wb-tabular"
                      >
                        <ProfileAvatarBadge name={p.name} avatarDataUrl={p.avatarDataUrl} size={16} />
                        <span className="truncate max-w-[140px] font-medium">{p.name}</span>
                        {count !== null && <span className="text-wb-muted">{count}</span>}
                      </span>
                    );
                  })}
                </div>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  className="wb-pill-btn is-primary is-compact active:scale-[0.97]"
                  onClick={onBack}
                >
                  {t("profiles.backAndCreate", "Back & Create Browser")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2.5 rounded-[10px] border-[0.5px] border-wb-sep bg-wb-subtle/70 p-2.5">
                <code className="block flex-1 min-w-0 text-[11px] leading-relaxed wb-mono text-wb-text break-all select-all">
                  {activeCmd || t("common.loading", "Loading…")}
                </code>
                <button
                  type="button"
                  className="wb-pill-btn is-compact active:scale-[0.97] shrink-0"
                  disabled={!activeCmd}
                  onClick={() => void copyCommand()}
                >
                  {copied ? <Check size={11.5} className="text-wb-green" /> : <Copy size={11.5} />}
                  <span>{copied ? t("common.copied", "Copied") : t("common.copy", "Copy")}</span>
                </button>
              </div>
              <div className="flex items-center gap-2 text-[11.5px] text-wb-muted">
                <span
                  className={`w-[6px] h-[6px] rounded-full shrink-0 ${
                    ticket?.status === "expired" ? "bg-wb-orange" : "bg-wb-accent animate-pulse"
                  }`}
                />
                <span>
                  {ticket?.status === "expired"
                    ? t("profiles.ticketExpired", "This command expired. Click New command to generate another.")
                    : t("profiles.waitingForPush", "Waiting for command to finish… (valid for 5 minutes)")}
                </span>
              </div>
            </>
          )}
        </div>
      ) : (
        <form
          id="asd-direct-import-form"
          className="flex flex-col gap-2.5 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSaveDirect();
          }}
        >
          <div className="flex flex-col gap-1">
            <label htmlFor="asd-profile-name-input" className="text-[12px] font-medium text-wb-text">
              {t("profiles.directNameLabel", "Profile name (optional)")}
            </label>
            <input
              id="asd-profile-name-input"
              type="text"
              className="wb-input"
              placeholder={t("profiles.directNamePlaceholder", "Auto-detected from cookie domain")}
              value={profileName}
              onChange={(e) => setProfileName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1 flex-1">
            <span className="text-[11.5px] text-wb-muted">
              {t("profiles.pasteHint", "Supports Copy as cURL, Cookie JSON arrays, or Netscape cookies.txt (including HttpOnly).")}
            </span>
            <textarea
              className="w-full h-[148px] rounded-[10px] border-[0.5px] border-wb-sep bg-wb-input px-3 py-2 text-[11.5px] wb-mono text-wb-text outline-none focus:border-wb-accent focus:ring-2 focus:ring-wb-accent/20 resize-none"
              placeholder={t("profiles.pastePlaceholder", "curl 'https://example.com' -H 'cookie: session=...'")}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              spellCheck={false}
            />
          </div>
        </form>
      )}
    </div>
  );
}

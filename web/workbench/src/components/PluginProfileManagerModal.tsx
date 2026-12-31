import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, Pencil, Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { InstanceConfig } from "@anyscreendive/protocol/osp";
import { isSupportedInstanceSchema, parseInstanceSchemaFields, type InstanceDraftValues } from "../lib/instance-schema.ts";
import { localizeSchemaFieldLabel, localizeSchemaOptionLabel } from "../extensions/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import {
  formatProfileDisplayName,
  formatProfileSummary,
  getProfileCookieCount,
  ProfileImportPanel,
  type PluginProfileDTO,
  type ProfileFieldOptionDTO,
} from "./PluginProfileSection.tsx";
import { ProfileAvatarBadge } from "./ProfileAvatarBadge.tsx";
import { MacBadge, MacDialog, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

type ManagerView = "list" | "edit" | "import";

export interface PluginProfileManagerModalProps {
  readonly open: boolean;
  readonly pluginId: string;
  readonly pluginName: string;
  readonly onOpenChange: (open: boolean) => void;
}

const PAIRED_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["viewportWidth", "viewportHeight"],
  ["width", "height"],
  ["preferredWidth", "preferredHeight"],
];

export function PluginProfileManagerModal({ open, pluginId, pluginName, onOpenChange }: PluginProfileManagerModalProps) {
  const { t } = useTranslation();
  const { bumpProfilesRevision, addToast } = useWorkbenchStore();

  const [view, setView] = useState<ManagerView>("list");
  const [profiles, setProfiles] = useState<PluginProfileDTO[]>([]);
  const [configSchema, setConfigSchema] = useState<InstanceConfig | null>(null);
  const [fieldOptions, setFieldOptions] = useState<Record<string, ProfileFieldOptionDTO[]>>({});
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<PluginProfileDTO | null>(null);
  const [editName, setEditName] = useState("");
  const [editValues, setEditValues] = useState<InstanceDraftValues>({});
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [directFooter, setDirectFooter] = useState<{ active: boolean; canSubmit: boolean; busy: boolean }>({
    active: false,
    canSubmit: false,
    busy: false,
  });

  const encPlugin = encodeURIComponent(pluginId);

  const loadProfiles = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/v1/plugins/${encPlugin}/profiles`, { credentials: "same-origin" });
      const data = (await res.json()) as {
        ok?: boolean;
        profiles?: PluginProfileDTO[];
        fieldOptions?: Record<string, ProfileFieldOptionDTO[]>;
        profileConfigSchema?: InstanceConfig;
        error?: string;
      };
      if (!res.ok || !data.ok) throw new Error(data.error || t("profiles.loadFailed", "Failed to load profiles"));
      setProfiles(Array.isArray(data.profiles) ? data.profiles : []);
      setFieldOptions(data.fieldOptions ?? {});
      setConfigSchema(data.profileConfigSchema && isSupportedInstanceSchema(data.profileConfigSchema) ? data.profileConfigSchema : null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [encPlugin, t]);

  useEffect(() => {
    if (!open) {
      setConfirmDeleteId(null);
      setErrorMsg(null);
      setDirectFooter({ active: false, canSubmit: false, busy: false });
      return;
    }
    setView("list");
    setEditing(null);
    void loadProfiles();
  }, [open, loadProfiles]);

  const schemaFields = useMemo(() => (configSchema ? parseInstanceSchemaFields(configSchema) : []), [configSchema]);

  const startEdit = (prof: PluginProfileDTO) => {
    setEditing(prof);
    setEditName(formatProfileDisplayName(prof, t));
    const draft: InstanceDraftValues = {};
    for (const f of schemaFields) {
      const cur = prof.defaultConfig?.[f.key];
      if (f.type === "boolean") draft[f.key] = cur !== undefined ? Boolean(cur) : Boolean(f.defaultValue ?? false);
      else draft[f.key] = cur !== undefined && cur !== null ? String(cur) : f.defaultValue !== undefined ? String(f.defaultValue) : "";
    }
    setEditValues(draft);
    setErrorMsg(null);
    setConfirmDeleteId(null);
    setView("edit");
  };

  const handleSaveEdit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!editing || saving) return;
    const cleanName = editName.trim();
    if (!cleanName) {
      setErrorMsg(t("devices.validationFailed"));
      return;
    }
    const defaultConfig: Record<string, unknown> = {};
    for (const f of schemaFields) {
      const raw = editValues[f.key];
      if (f.type === "boolean") defaultConfig[f.key] = Boolean(raw);
      else if (f.type === "number") {
        const s = String(raw ?? "").trim();
        if (s !== "") defaultConfig[f.key] = Number(s);
      } else {
        defaultConfig[f.key] = String(raw ?? "").trim();
      }
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/v1/plugins/${encPlugin}/profiles/${encodeURIComponent(editing.id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: cleanName, defaultConfig }),
      });
      const data = (await res.json()) as { ok?: boolean; profile?: PluginProfileDTO; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || t("profiles.updateFailed", "Failed to update profile"));
      bumpProfilesRevision();
      await loadProfiles();
      setEditing(null);
      setView("list");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (profileId: string) => {
    if (deletingId) return;
    setDeletingId(profileId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/v1/plugins/${encPlugin}/profiles/${encodeURIComponent(profileId)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || t("profiles.deleteFailed", "Failed to remove profile"));
      }
      setConfirmDeleteId(null);
      bumpProfilesRevision();
      setProfiles((prev) => prev.filter((p) => p.id !== profileId));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("profiles.deleteFailed", "Failed to remove profile"));
    } finally {
      setDeletingId(null);
    }
  };

  const sourceBadge = (source: PluginProfileDTO["source"]) => {
    if (source === "builtin") return <MacBadge tone="neutral">{t("profiles.sourceBuiltin", "Built-in")}</MacBadge>;
    if (source === "host") return <MacBadge tone="accent">{t("profiles.sourceHost", "Host")}</MacBadge>;
    return <MacBadge tone="green">{t("profiles.sourceImported", "Imported")}</MacBadge>;
  };

  const fieldGroups = useMemo(() => {
    const consumed = new Set<string>();
    const out: Array<{ kind: "pair"; left: (typeof schemaFields)[number]; right: (typeof schemaFields)[number] } | { kind: "single"; field: (typeof schemaFields)[number] }> = [];
    for (const f of schemaFields) {
      if (consumed.has(f.key)) continue;
      const pair = PAIRED_KEYS.find(([a, b]) => a === f.key && schemaFields.some((x) => x.key === b && !consumed.has(x.key)));
      if (pair) {
        const right = schemaFields.find((x) => x.key === pair[1])!;
        consumed.add(f.key);
        consumed.add(right.key);
        out.push({ kind: "pair", left: f, right });
      } else {
        consumed.add(f.key);
        out.push({ kind: "single", field: f });
      }
    }
    return out;
  }, [schemaFields]);

  const title =
    view === "edit" && editing
      ? `${t("profiles.editProfileTitle", "Edit Profile")} · ${formatProfileDisplayName(editing, t)}`
      : view === "import"
        ? t("profiles.importPanelTitle", "Import Persistent Profile")
        : `${t("profiles.manageProfiles", "Manage Profiles")} · ${pluginName}`;

  const subtitle =
    view === "import"
      ? t("profiles.importPanelSubtitle")
      : t("profiles.manageSubtitle", "Edit default launch settings or manage imported profiles.");

  return (
    <MacDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving && !deletingId) onOpenChange(false);
      }}
      title={title}
      subtitle={subtitle}
      closeAriaLabel={t("common.close")}
      maxWidth={560}
      footer={
        view === "edit" ? (
          <>
            <button type="button" className="wb-pill-btn active:scale-[0.97]" disabled={saving} onClick={() => setView("list")}>
              {t("common.cancel")}
            </button>
            <button type="submit" form="asd-profile-edit-form" className="wb-pill-btn is-primary active:scale-[0.97]" disabled={saving}>
              {saving ? t("common.saving") : t("common.save", "Save")}
            </button>
          </>
        ) : view === "import" ? (
          <>
            <button type="button" className="wb-pill-btn active:scale-[0.97]" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </button>
            {directFooter.active && (
              <button
                type="submit"
                form="asd-direct-import-form"
                className="wb-pill-btn is-primary active:scale-[0.97]"
                disabled={!directFooter.canSubmit || directFooter.busy}
              >
                {directFooter.busy ? t("common.saving") : t("profiles.saveProfile", "Save Profile")}
              </button>
            )}
          </>
        ) : (
          <button type="button" className="wb-pill-btn active:scale-[0.97]" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </button>
        )
      }
    >
      <div className="min-h-[300px] flex flex-col gap-3">
        {errorMsg && (
          <div role="alert" className="px-3 py-2 rounded-[9px] text-[12px] bg-wb-red-soft border-[0.5px] border-wb-red-border text-wb-red">
            {errorMsg}
          </div>
        )}

        {view === "list" && (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-wb-muted wb-tabular">
                {t("profiles.selectTitle", "Profile")} ({profiles.length})
              </span>
              <button
                type="button"
                className="wb-pill-btn is-compact active:scale-[0.97]"
                onClick={() => {
                  setErrorMsg(null);
                  setConfirmDeleteId(null);
                  setView("import");
                }}
              >
                <Plus size={12} />
                <span>{t("profiles.importBtn", "Import Profile")}</span>
              </button>
            </div>

            {loading ? (
              <div className="py-12 text-center text-[12px] text-wb-muted">{t("common.loading")}</div>
            ) : (
              <div className="rounded-[11px] border-[0.5px] border-wb-sep divide-y divide-wb-sep overflow-hidden">
                {profiles.map((prof) => {
                  const displayName = formatProfileDisplayName(prof, t);
                  const count = getProfileCookieCount(prof);
                  const metaLine = [
                    formatProfileSummary(prof),
                    count !== null ? t("profiles.cookieCount", { count }) : "",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const confirming = confirmDeleteId === prof.id;
                  return (
                    <div key={prof.id} className="flex items-center gap-3 px-3 py-2.5 bg-wb-card">
                      {prof.source === "builtin" ? (
                        <span className="w-8 h-8 rounded-full inline-flex items-center justify-center bg-wb-subtle border-[0.5px] border-wb-sep text-wb-muted shrink-0">
                          <Plus size={14} />
                        </span>
                      ) : (
                        <ProfileAvatarBadge name={displayName} avatarDataUrl={prof.avatarDataUrl} size={32} />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[12.5px] font-medium text-wb-text truncate">{displayName}</span>
                          {sourceBadge(prof.source)}
                        </div>
                        <div className="text-[11px] text-wb-muted wb-tabular truncate mt-0.5">
                          {metaLine || prof.subtitle || prof.id}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {confirming ? (
                          <>
                            <button
                              type="button"
                              className="wb-pill-btn is-compact active:scale-[0.97]"
                              disabled={deletingId === prof.id}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {t("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className="wb-pill-btn is-compact is-danger active:scale-[0.97]"
                              disabled={deletingId === prof.id}
                              onClick={() => void handleDelete(prof.id)}
                            >
                              {deletingId === prof.id ? t("common.deleting") : t("profiles.confirmDelete", "Confirm")}
                            </button>
                          </>
                        ) : (
                          <>
                            {prof.editable !== false && (
                              <button
                                type="button"
                                className="wb-pill-btn is-compact active:scale-[0.97]"
                                onClick={() => startEdit(prof)}
                              >
                                <Pencil size={11.5} />
                                <span>{t("profiles.editBtn", "Edit")}</span>
                              </button>
                            )}
                            {prof.deletable === true && (
                              <button
                                type="button"
                                aria-label={t("common.remove")}
                                className="wb-pill-btn is-icon-only is-danger active:scale-[0.97]"
                                onClick={() => setConfirmDeleteId(prof.id)}
                              >
                                <Trash2 size={12.5} />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {view === "edit" && editing && (
          <form id="asd-profile-edit-form" onSubmit={(e) => void handleSaveEdit(e)} className="flex flex-col gap-3.5">
            <div className="flex items-center gap-2">
              <button type="button" className="wb-pill-btn is-compact active:scale-[0.97]" onClick={() => setView("list")}>
                <ArrowLeft size={12} />
                <span>{t("profiles.backToCreate", "Back")}</span>
              </button>
              {sourceBadge(editing.source)}
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="asd-edit-profile-name" className="text-[12px] font-medium text-wb-text">
                {t("devices.field_name", { defaultValue: "Display Name" })}
              </label>
              <input
                id="asd-edit-profile-name"
                type="text"
                className="wb-input"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
              />
            </div>

            {fieldGroups.map((g) => {
              const renderField = (field: (typeof schemaFields)[number]) => {
                const label = localizeSchemaFieldLabel(field.key, field.label, t);
                const dynamicOpts = fieldOptions[field.key];
                if (field.type === "boolean") {
                  return (
                    <div key={field.key} className="flex items-center justify-between gap-3 py-0.5">
                      <span className="text-[12px] font-medium text-wb-text">{label}</span>
                      <MacSwitch
                        checked={Boolean(editValues[field.key])}
                        onCheckedChange={(checked) => setEditValues((prev) => ({ ...prev, [field.key]: checked }))}
                        ariaLabel={label}
                      />
                    </div>
                  );
                }
                return (
                  <div key={field.key} className="flex flex-col gap-1 min-w-0">
                    <label htmlFor={`asd-prof-cfg-${field.key}`} className="text-[12px] font-medium text-wb-text truncate">
                      {label}
                    </label>
                    {dynamicOpts && dynamicOpts.length > 0 ? (
                      <MacSelect
                        value={String(editValues[field.key] ?? "")}
                        onValueChange={(next) => setEditValues((prev) => ({ ...prev, [field.key]: next }))}
                        ariaLabel={label}
                        placeholder={localizeSchemaOptionLabel("", "Auto-detect", t)}
                        options={[
                          { value: "", label: localizeSchemaOptionLabel("", "Auto-detect", t) },
                          ...dynamicOpts.map((opt) => ({
                            value: opt.value,
                            label: localizeSchemaOptionLabel(opt.value, opt.label, t),
                          })),
                        ]}
                        className="w-full"
                      />
                    ) : (
                      <input
                        id={`asd-prof-cfg-${field.key}`}
                        type={field.type === "number" ? "number" : "text"}
                        inputMode={field.type === "number" ? "numeric" : undefined}
                        className="wb-input wb-tabular"
                        value={String(editValues[field.key] ?? "")}
                        placeholder={field.defaultValue !== undefined ? String(field.defaultValue) : ""}
                        onChange={(e) => setEditValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      />
                    )}
                  </div>
                );
              };
              return g.kind === "pair" ? (
                <div key={`${g.left.key}:${g.right.key}`} className="grid grid-cols-2 gap-3">
                  {renderField(g.left)}
                  {renderField(g.right)}
                </div>
              ) : (
                renderField(g.field)
              );
            })}
          </form>
        )}

        {view === "import" && (
          <ProfileImportPanel
            pluginId={pluginId}
            onBack={() => {
              setDirectFooter({ active: false, canSubmit: false, busy: false });
              setView("list");
            }}
            onProfilesImported={(_saved, autoReturn) => {
              bumpProfilesRevision();
              void loadProfiles();
              if (autoReturn) setView("list");
            }}
            onDirectStateChange={setDirectFooter}
          />
        )}
      </div>
    </MacDialog>
  );
}

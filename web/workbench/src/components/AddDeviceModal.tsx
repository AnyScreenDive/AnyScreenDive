import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Eye, EyeOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { localizeSchemaFieldLabel, localizeSchemaOptionLabel } from "../extensions/types.ts";
import {
  createInitialDraft,
  isSupportedInstanceSchema,
  parseInstanceSchemaFields,
  validateAndBuildInstancePayload,
  type InstanceDraftValues,
  type InstanceEnvMode,
} from "../lib/instance-schema.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import {
  ProfileImportPanel,
  ProfileSelectGrid,
  type PluginProfileDTO,
  type ProfileFieldOptionDTO,
} from "./PluginProfileSection.tsx";
import { MacDialog, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

export function AddDeviceModal() {
  const { t } = useTranslation();
  const {
    addDevicePlugin,
    addDeviceInitialMode,
    closeAddDeviceModal,
    bumpProfilesRevision,
    refreshDevicesAndPlugins,
    addToast,
  } = useWorkbenchStore();

  const schema = addDevicePlugin?.instanceConfigSchema;
  const validSchema = useMemo(() => (isSupportedInstanceSchema(schema) ? schema : null), [schema]);
  const fields = useMemo(() => (validSchema ? parseInstanceSchemaFields(validSchema) : []), [validSchema]);
  const supportsProfiles = Boolean(addDevicePlugin?.features?.includes("instance-profiles"));

  const [mode, setMode] = useState<"create" | "import">("create");
  const [values, setValues] = useState<InstanceDraftValues>({});
  const [envModes, setEnvModes] = useState<InstanceEnvMode>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [profiles, setProfiles] = useState<PluginProfileDTO[]>([]);
  const [fieldOptions, setFieldOptions] = useState<Record<string, ProfileFieldOptionDTO[]>>({});
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [deletingProfileId, setDeletingProfileId] = useState<string | null>(null);
  const [nameEditedByUser, setNameEditedByUser] = useState(false);
  const [directFooterState, setDirectFooterState] = useState<{ active: boolean; canSubmit: boolean; busy: boolean }>({
    active: false,
    canSubmit: false,
    busy: false,
  });

  const loadProfiles = useCallback(async (pluginId: string) => {
    setLoadingProfiles(true);
    try {
      const res = await fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/profiles`, {
        credentials: "same-origin",
      });
      const data = (await res.json()) as {
        ok?: boolean;
        profiles?: PluginProfileDTO[];
        fieldOptions?: Record<string, ProfileFieldOptionDTO[]>;
      };
      if (res.ok && data.ok) {
        const list = Array.isArray(data.profiles) ? data.profiles : [];
        setProfiles(list);
        setFieldOptions(data.fieldOptions ?? {});
        const builtin = list.find((p) => p.source === "builtin");
        if (builtin) setSelectedProfileId((prev) => prev ?? builtin.id);
      }
    } catch {
      /* ignore transient fetch failure */
    } finally {
      setLoadingProfiles(false);
    }
  }, []);

  useEffect(() => {
    if (!addDevicePlugin) return;
    setMode(supportsProfiles && addDeviceInitialMode === "import" ? "import" : "create");
    setValues(createInitialDraft(fields));
    setEnvModes({});
    setRevealed({});
    setFieldErrors({});
    setFormError(null);
    setSubmitting(false);
    setSelectedProfileId(null);
    setNameEditedByUser(false);
    setProfiles([]);
    setFieldOptions({});
    if (supportsProfiles) {
      void loadProfiles(addDevicePlugin.pluginId);
    }
  }, [addDevicePlugin, addDeviceInitialMode, fields, supportsProfiles, loadProfiles]);

  if (!addDevicePlugin) return null;

  const setFieldValue = (key: string, value: string | boolean) => {
    if (key === "name") setNameEditedByUser(true);
    setValues((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSelectProfile = (profileId: string | null) => {
    setSelectedProfileId(profileId);
    if (!nameEditedByUser) {
      const prof = profileId ? profiles.find((p) => p.id === profileId) : null;
      setValues((prev) => ({ ...prev, name: prof ? `Chrome · ${prof.name}` : "" }));
    }
    setFieldErrors((prev) => {
      if (!("name" in prev)) return prev;
      const next = { ...prev };
      delete next.name;
      return next;
    });
  };

  const handleDeleteProfile = async (profileId: string) => {
    if (deletingProfileId) return;
    setDeletingProfileId(profileId);
    try {
      const res = await fetch(
        `/api/v1/plugins/${encodeURIComponent(addDevicePlugin.pluginId)}/profiles/${encodeURIComponent(profileId)}`,
        { method: "DELETE", credentials: "same-origin" },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || t("profiles.deleteFailed", "Failed to remove profile"));
      }
      setProfiles((prev) => prev.filter((p) => p.id !== profileId));
      bumpProfilesRevision();
      if (selectedProfileId === profileId) {
        setSelectedProfileId(null);
        if (!nameEditedByUser) setValues((prev) => ({ ...prev, name: "" }));
      }
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("profiles.deleteFailed", "Failed to remove profile"));
    } finally {
      setDeletingProfileId(null);
    }
  };

  const handleProfilesImported = (saved: readonly PluginProfileDTO[], autoReturn: boolean) => {
    bumpProfilesRevision();
    void loadProfiles(addDevicePlugin.pluginId);
    if (saved[0]) {
      setSelectedProfileId(saved[0].id);
      if (!nameEditedByUser) {
        setValues((prev) => ({ ...prev, name: `Chrome · ${saved[0]!.name}` }));
      }
    }
    if (autoReturn) setMode("create");
  };

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!validSchema || submitting) return;
    setFormError(null);
    const effValues: InstanceDraftValues =
      selectedProfileId && !String(values.name ?? "").trim()
        ? { ...values, name: `Chrome · ${profiles.find((p) => p.id === selectedProfileId)?.name ?? "Profile"}` }
        : values;
    const check = validateAndBuildInstancePayload(validSchema, fields, effValues, envModes);
    if (!check.ok) {
      setFieldErrors(check.fieldErrors);
      setFormError(t("devices.validationFailed"));
      return;
    }

    const payload: Record<string, unknown> = { ...check.payload };
    if (selectedProfileId) {
      payload.profileId = selectedProfileId;
      if (!nameEditedByUser && !String(values.name ?? "").trim()) {
        delete payload.name;
      }
    }

    setSubmitting(true);
    setFieldErrors({});
    try {
      await coreApi.createDeviceInstance(addDevicePlugin.pluginId, payload);
      await refreshDevicesAndPlugins();
      addToast("success", t("devices.addSuccess"));
      closeAddDeviceModal();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.fieldErrors && Object.keys(err.fieldErrors).length > 0) {
          setFieldErrors(err.fieldErrors);
        }
        const translated = err.errorCode ? t(`errors.${err.errorCode}`, { defaultValue: "" }) : "";
        setFormError(translated || err.message || t("devices.addFailed"));
      } else {
        setFormError(err instanceof Error ? err.message : t("devices.addFailed"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <MacDialog
      open={Boolean(addDevicePlugin)}
      onOpenChange={(open) => {
        if (!open && !submitting) closeAddDeviceModal();
      }}
      title={t("devices.instanceModalTitle", {
        plugin: t(`devices.pluginName_${addDevicePlugin.pluginId}`, { defaultValue: addDevicePlugin.name }),
      })}
      subtitle={mode === "import" ? t("profiles.importPanelSubtitle") : t("devices.instanceModalSubtitle")}
      closeAriaLabel={t("common.close")}
      maxWidth={540}
      footer={
        mode === "import" ? (
          <>
            <button
              type="button"
              className="wb-pill-btn active:scale-[0.97]"
              onClick={closeAddDeviceModal}
            >
              {t("common.close")}
            </button>
            {directFooterState.active && (
              <button
                type="submit"
                form="asd-direct-import-form"
                className="wb-pill-btn is-primary active:scale-[0.97]"
                disabled={!directFooterState.canSubmit || directFooterState.busy}
              >
                {directFooterState.busy ? t("common.saving", "Saving…") : t("profiles.saveProfile", "Save Profile")}
              </button>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              className="wb-pill-btn active:scale-[0.97]"
              disabled={submitting}
              onClick={closeAddDeviceModal}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="wb-pill-btn is-primary active:scale-[0.97]"
              disabled={!validSchema || submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting ? t("common.saving") : t("common.add")}
            </button>
          </>
        )
      }
    >
      {mode === "import" && supportsProfiles ? (
        <ProfileImportPanel
          pluginId={addDevicePlugin.pluginId}
          onBack={() => {
            setDirectFooterState({ active: false, canSubmit: false, busy: false });
            setMode("create");
          }}
          onProfilesImported={handleProfilesImported}
          onDirectStateChange={setDirectFooterState}
        />
      ) : !validSchema ? (
        <div className="text-[12.5px] text-wb-red py-2">{t("devices.invalidSchema")}</div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5" noValidate>
          {supportsProfiles && (
            <ProfileSelectGrid
              profiles={profiles}
              selectedProfileId={selectedProfileId}
              loading={loadingProfiles}
              deletingId={deletingProfileId}
              onSelect={handleSelectProfile}
              onOpenImport={() => setMode("import")}
              onDelete={(pid) => void handleDeleteProfile(pid)}
            />
          )}

          {(() => {
            const PAIRED_KEYS: ReadonlyArray<readonly [string, string]> = [
              ["host", "port"],
              ["width", "height"],
              ["viewportWidth", "viewportHeight"],
              ["preferredWidth", "preferredHeight"],
            ];
            const consumed = new Set<string>();
            const groups: Array<
              | { kind: "pair"; left: (typeof fields)[number]; right: (typeof fields)[number] }
              | { kind: "single"; field: (typeof fields)[number] }
            > = [];
            for (const f of fields) {
              if (consumed.has(f.key)) continue;
              const pair = PAIRED_KEYS.find(([a, b]) => a === f.key && fields.some((x) => x.key === b && !consumed.has(x.key)));
              if (pair) {
                const right = fields.find((x) => x.key === pair[1])!;
                consumed.add(f.key);
                consumed.add(right.key);
                groups.push({ kind: "pair", left: f, right });
              } else {
                consumed.add(f.key);
                groups.push({ kind: "single", field: f });
              }
            }

            const renderField = (field: (typeof fields)[number]) => {
              if (supportsProfiles && (field.key === "profileDirectory" || field.key === "profileId")) return null;
              const errMsg = fieldErrors[field.key];
              const useEnv = Boolean(field.envAlternative && envModes[field.key]);
              const isSecret = field.format === "secret";
              const isRevealed = Boolean(revealed[field.key]);
              const dynamicOptions = fieldOptions[field.key];
              const fieldLabel = localizeSchemaFieldLabel(field.key, field.label, t);
              const effectiveRequired = field.key === "name" && selectedProfileId ? false : field.required;

              return (
                <div key={field.key} className="flex flex-col gap-1 min-w-0">
                  {field.type === "boolean" && !useEnv ? (
                    <div className="flex items-center justify-between gap-3 py-0.5">
                      <div className="min-w-0">
                        <label className="text-[12px] font-medium text-wb-text" htmlFor={`asd-field-${field.key}`}>
                          {fieldLabel}
                          {effectiveRequired && <span className="ml-1 text-wb-red" title={t("devices.requiredMarker")}>*</span>}
                        </label>
                        {field.description && (
                          <div className="text-[11px] text-wb-faint mt-0.5">{field.description}</div>
                        )}
                      </div>
                      <MacSwitch
                        checked={Boolean(values[field.key])}
                        onCheckedChange={(checked) => setFieldValue(field.key, checked)}
                        ariaLabel={fieldLabel}
                      />
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-[12px] font-medium text-wb-text truncate" htmlFor={`asd-field-${field.key}`}>
                          {fieldLabel}
                          {effectiveRequired && <span className="ml-1 text-wb-red" title={t("devices.requiredMarker")}>*</span>}
                        </label>
                        {field.envAlternative && (
                          <label className="inline-flex items-center gap-1.5 text-[11px] text-wb-muted cursor-pointer shrink-0">
                            <input
                              type="checkbox"
                              checked={useEnv}
                              onChange={(e) => {
                                setEnvModes((prev) => ({ ...prev, [field.key]: e.target.checked }));
                                setFieldErrors((prev) => {
                                  const next = { ...prev };
                                  delete next[field.key];
                                  return next;
                                });
                              }}
                            />
                            <span>{t("devices.envAlternativeLabel", { envField: field.envAlternative })}</span>
                          </label>
                        )}
                      </div>

                      {useEnv && field.envAlternative ? (
                        <input
                          id={`asd-field-${field.key}`}
                          type="text"
                          className={`wb-input wb-mono ${errMsg ? "is-invalid" : ""}`}
                          placeholder={t("devices.envAlternativePlaceholder")}
                          value={String(values[field.envAlternative] ?? "")}
                          onChange={(e) => setFieldValue(field.envAlternative!, e.target.value)}
                        />
                      ) : dynamicOptions && dynamicOptions.length > 0 ? (
                        <MacSelect
                          value={String(values[field.key] ?? "")}
                          onValueChange={(next) => setFieldValue(field.key, next)}
                          ariaLabel={fieldLabel}
                          placeholder={localizeSchemaOptionLabel("", "Auto-detect", t)}
                          options={dynamicOptions.map((opt) => ({
                            value: opt.value,
                            label: localizeSchemaOptionLabel(opt.value, opt.label, t),
                          }))}
                          className="w-full"
                        />
                      ) : field.enumValues ? (
                        <MacSelect
                          value={String(values[field.key] ?? "")}
                          onValueChange={(next) => setFieldValue(field.key, next)}
                          ariaLabel={fieldLabel}
                          options={field.enumValues.map((v) => ({ value: String(v), label: String(v) }))}
                          className="w-full"
                        />
                      ) : (
                        <div className="relative flex items-center">
                          <input
                            id={`asd-field-${field.key}`}
                            type={isSecret && !isRevealed ? "password" : field.type === "number" ? "number" : "text"}
                            inputMode={field.type === "number" ? "numeric" : undefined}
                            autoComplete={isSecret ? "new-password" : "off"}
                            className={`wb-input ${isSecret ? "pr-9" : ""} ${errMsg ? "is-invalid" : ""}`}
                            placeholder={
                              field.format === "hostname"
                                ? "127.0.0.1"
                                : field.format === "uri"
                                  ? "https://example.org"
                                  : field.defaultValue !== undefined
                                    ? String(field.defaultValue)
                                    : ""
                            }
                            value={String(values[field.key] ?? "")}
                            onChange={(e) => setFieldValue(field.key, e.target.value)}
                          />
                          {isSecret && (
                            <button
                              type="button"
                              className="absolute right-1.5 w-7 h-7 inline-flex items-center justify-center rounded-md border-0 bg-transparent text-wb-muted hover:text-wb-text cursor-pointer"
                              onClick={() => setRevealed((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
                              aria-label={isRevealed ? t("chat.askUserSecretHide") : t("chat.askUserSecretShow")}
                            >
                              {isRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
                            </button>
                          )}
                        </div>
                      )}

                      {isSecret && !useEnv && (
                        <div className="text-[11px] text-wb-faint">{t("devices.secretHint")}</div>
                      )}
                      {field.description && !isSecret && (
                        <div className="text-[11px] text-wb-faint">{field.description}</div>
                      )}
                    </>
                  )}
                  {errMsg && <div className="text-[11px] text-wb-red font-medium">{errMsg}</div>}
                </div>
              );
            };

            return groups.map((g) =>
              g.kind === "pair" ? (
                <div
                  key={`${g.left.key}:${g.right.key}`}
                  className={g.left.key === "host" ? "grid grid-cols-[minmax(0,1fr)_120px] gap-3" : "grid grid-cols-2 gap-3"}
                >
                  {renderField(g.left)}
                  {renderField(g.right)}
                </div>
              ) : (
                renderField(g.field)
              ),
            );
          })()}

          {formError && (
            <div role="alert" className="text-[12px] text-wb-red bg-wb-red-soft border-[0.5px] border-wb-red-border rounded-lg px-3 py-2">
              {formError}
            </div>
          )}
        </form>
      )}
    </MacDialog>
  );
}


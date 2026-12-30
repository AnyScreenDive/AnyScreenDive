import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Eye, EyeOff } from "lucide-react";
import { useTranslation } from "react-i18next";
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
import { MacDialog, MacSelect, MacSwitch } from "./ui/MacPrimitives.tsx";

export function AddDeviceModal() {
  const { t } = useTranslation();
  const { addDevicePlugin, closeAddDeviceModal, refreshDevicesAndPlugins, addToast } = useWorkbenchStore();

  const schema = addDevicePlugin?.instanceConfigSchema;
  const validSchema = useMemo(() => (isSupportedInstanceSchema(schema) ? schema : null), [schema]);
  const fields = useMemo(() => (validSchema ? parseInstanceSchemaFields(validSchema) : []), [validSchema]);

  const [values, setValues] = useState<InstanceDraftValues>({});
  const [envModes, setEnvModes] = useState<InstanceEnvMode>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!addDevicePlugin) return;
    setValues(createInitialDraft(fields));
    setEnvModes({});
    setRevealed({});
    setFieldErrors({});
    setFormError(null);
    setSubmitting(false);
  }, [addDevicePlugin, fields]);

  if (!addDevicePlugin) return null;

  const setFieldValue = (key: string, value: string | boolean) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!validSchema || submitting) return;
    setFormError(null);
    const check = validateAndBuildInstancePayload(validSchema, fields, values, envModes);
    if (!check.ok) {
      setFieldErrors(check.fieldErrors);
      setFormError(t("devices.validationFailed"));
      return;
    }

    setSubmitting(true);
    setFieldErrors({});
    try {
      await coreApi.createDeviceInstance(addDevicePlugin.pluginId, check.payload);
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
      title={t("devices.instanceModalTitle", { plugin: addDevicePlugin.name })}
      subtitle={t("devices.instanceModalSubtitle")}
      closeAriaLabel={t("common.close")}
      footer={
        <>
          <button
            type="button"
            className="wb-pill-btn"
            disabled={submitting}
            onClick={closeAddDeviceModal}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="wb-pill-btn is-primary"
            disabled={!validSchema || submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting ? t("common.saving") : t("common.add")}
          </button>
        </>
      }
    >
      {!validSchema ? (
        <div className="text-[12.5px] text-wb-red py-2">{t("devices.invalidSchema")}</div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5" noValidate>
          {fields.map((field) => {
            const errMsg = fieldErrors[field.key];
            const useEnv = Boolean(field.envAlternative && envModes[field.key]);
            const isSecret = field.format === "secret";
            const isRevealed = Boolean(revealed[field.key]);

            return (
              <div key={field.key} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[12px] font-medium text-wb-text" htmlFor={`asd-field-${field.key}`}>
                    {field.label}
                    {field.required && <span className="ml-1 text-wb-red" title={t("devices.requiredMarker")}>*</span>}
                  </label>
                  {field.envAlternative && (
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-wb-muted cursor-pointer">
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
                ) : field.type === "boolean" ? (
                  <div className="flex items-center justify-between py-0.5">
                    <span className="text-[11.5px] text-wb-muted">{field.description ?? field.label}</span>
                    <MacSwitch
                      checked={Boolean(values[field.key])}
                      onCheckedChange={(checked) => setFieldValue(field.key, checked)}
                      ariaLabel={field.label}
                    />
                  </div>
                ) : field.enumValues ? (
                  <MacSelect
                    value={String(values[field.key] ?? "")}
                    onValueChange={(next) => setFieldValue(field.key, next)}
                    ariaLabel={field.label}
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
                {field.description && field.type !== "boolean" && !isSecret && (
                  <div className="text-[11px] text-wb-faint">{field.description}</div>
                )}
                {errMsg && <div className="text-[11px] text-wb-red font-medium">{errMsg}</div>}
              </div>
            );
          })}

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

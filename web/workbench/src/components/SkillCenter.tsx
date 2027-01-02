import { useEffect, useState, type FormEvent } from "react";
import { ArrowUpRight, FolderPlus, Puzzle, Sparkles, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import type { WorkbenchContext } from "../extensions/types.ts";
import { copyTextSafely } from "../lib/clipboard.ts";
import { readHashOrSearchParam } from "../lib/routes.ts";
import { coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { MacDialog, MacSegmentedControl, MacSwitch } from "./ui/MacPrimitives.tsx";

const cleanDesc = (raw: string | null | undefined, fallback: string) =>
  (raw ?? "")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/\s+/g, " ")
    .trim() || fallback;

export function SkillCenter() {
  const { t } = useTranslation();
  const extension = useWorkbenchExtension();
  const {
    route,
    capabilities,
    plugins,
    skills,
    skills: { installed, skills: builtin, importDirs },
    devices,
    settings,
    language,
    resolvedTheme,
    refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettingsAndStorage,
    openAddDeviceModal,
    requestSkillInsert,
    addToast,
    navigate,
  } = useWorkbenchStore();

  const extraTabs = extension?.skillCenterTabs ?? [];
  const [activeTab, setActiveTab] = useState(() => {
    const tab = readHashOrSearchParam("tab");
    return extraTabs.find((item) => item.id === tab)?.id ?? "installed";
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [localDirDraft, setLocalDirDraft] = useState("");
  const [pendingUninstall, setPendingUninstall] = useState<string | null>(null);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  const runAction = async (key: string, fn: () => Promise<void>, fallbackErr: string) => {
    setBusyKey(key);
    try {
      await fn();
    } catch (e) {
      addToast("error", e instanceof Error ? e.message : fallbackErr);
    } finally {
      setBusyKey(null);
    }
  };

  const handleUseSkill = async (skillName: string) => {
    const target = devices.find((d) => d.state !== "offline") ?? devices[0];
    if (target) {
      requestSkillInsert(skillName);
      navigate({ page: "device", pluginId: target.pluginId, deviceId: target.id });
      return;
    }
    const token = `/skill:${skillName} `;
    const copied = await copyTextSafely(token);
    addToast(
      copied ? "success" : "error",
      copied
        ? t("skillsCenter.useCopiedOpening", { name: skillName })
        : `${t("common.copyFailed", "Copy failed — select text manually")} — ${t("skillsCenter.useFallback", { name: skillName })}`,
    );
  };

  const handleAddLocalDir = async (e: FormEvent) => {
    e.preventDefault();
    const dir = localDirDraft.trim();
    if (!dir) return;
    await runAction(
      "local-import",
      async () => {
        const next = await coreApi.importSkillDir(dir);
        useWorkbenchStore.setState({ skills: next });
        setLocalDirDraft("");
        setImportOpen(false);
        addToast("success", t("skillsCenter.importSuccess", { dir }));
      },
      t("skillsCenter.importFailed"),
    );
  };

  const handleRemoveLocalDir = async (dir: string) => {
    await runAction(
      `rm-dir:${dir}`,
      async () => {
        const next = await coreApi.removeSkillDir(dir);
        useWorkbenchStore.setState({ skills: next });
        addToast("info", t("skillsCenter.removeDirSuccess", { dir }));
      },
      t("skillsCenter.removeDirFailed"),
    );
  };

  const handleConfirmUninstall = async () => {
    if (!pendingUninstall) return;
    const name = pendingUninstall;
    await runAction(
      name,
      async () => {
        await coreApi.uninstallSkill(name);
        await refreshSkills();
        setPendingUninstall(null);
        addToast("info", t("skillsCenter.uninstallSuccess", { name }));
      },
      t("skillsCenter.uninstallFailed"),
    );
  };

  const noDesc = t("skillsCenter.noDesc");
  const activeCustomTab = extraTabs.find((tab) => tab.id === activeTab) ?? null;
  const wbCtx: WorkbenchContext = {
    route,
    capabilities,
    plugins,
    devices,
    skills,
    settings,
    language,
    resolvedTheme,
    navigate,
    refreshDevices: refreshDevicesAndPlugins,
    refreshSkills,
    refreshSettings: refreshSettingsAndStorage,
    openAddDeviceModal,
    addToast,
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <header className="wb-page-header">
        <div className="flex flex-col min-w-0">
          <h1 className="wb-page-title">{t("skillsCenter.title")}</h1>
          <span className="wb-page-subtitle wb-tabular">
            {t("skillsCenter.subtitle", { installed: installed.length, builtin: builtin.length })}
          </span>
        </div>
        {extraTabs.length > 0 && (
          <div className="ml-auto flex items-center gap-2 shrink-0">
            <MacSegmentedControl
              value={activeCustomTab ? activeCustomTab.id : "installed"}
              onValueChange={setActiveTab}
              ariaLabel={t("skillsCenter.title")}
              options={[
                { value: "installed", label: t("skillsCenter.installedTab", "Installed") },
                ...extraTabs.map((tab) => ({ value: tab.id, label: tab.label })),
              ]}
            />
          </div>
        )}
      </header>

      <div className="wb-scroll-page wb-scroll-hidden">
        {activeCustomTab ? (
          <div className="wb-centered-col !max-w-[920px]">{activeCustomTab.render(wbCtx)}</div>
        ) : (
        <div className="wb-centered-col !max-w-[920px]">
          <section>
            <div className="wb-section-head">
              <h2 className="wb-section-title">{t("skillsCenter.installedSection")}</h2>
            </div>
            {importOpen && (
              <form className="wb-card p-3 mb-2.5 flex gap-2 items-center" onSubmit={(e) => void handleAddLocalDir(e)}>
                <input
                  className="wb-input wb-mono flex-1"
                  placeholder={t("skillsCenter.localImportPlaceholder")}
                  value={localDirDraft}
                  onChange={(e) => setLocalDirDraft(e.target.value)}
                  autoFocus
                />
                <button
                  type="submit"
                  className="wb-pill-btn is-primary is-compact"
                  disabled={busyKey === "local-import" || !localDirDraft.trim()}
                >
                  {busyKey === "local-import" ? t("skillsCenter.importing") : t("skillsCenter.addDir")}
                </button>
                <button
                  type="button"
                  className="wb-pill-btn is-compact"
                  onClick={() => {
                    setImportOpen(false);
                    setLocalDirDraft("");
                  }}
                >
                  {t("common.cancel")}
                </button>
              </form>
            )}
            {installed.length === 0 ? (
              <div className="wb-source-empty">
                <span className="w-8 h-8 rounded-[9px] inline-flex items-center justify-center shrink-0 bg-wb-purple-soft text-wb-purple">
                  <Puzzle size={15} />
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-[13.5px] font-semibold">{t("skillsCenter.emptyTitle")}</div>
                  <div className="text-[12px] mt-0.5 text-wb-muted">{t("skillsCenter.emptyBody")}</div>
                </div>
                <button type="button" className="wb-link-btn" onClick={() => setImportOpen(true)}>
                  {t("skillsCenter.localImport")}
                </button>
              </div>
            ) : (
              <div className="wb-card">
                {installed.map((skill) => (
                  <div key={`${skill.source}:${skill.name}`} className="wb-row">
                    <span className="w-8 h-8 rounded-[9px] inline-flex items-center justify-center shrink-0 bg-wb-purple-soft text-wb-purple">
                      <Puzzle size={15} />
                    </span>
                    <div className="wb-row-main">
                      <div className="wb-row-title-line">
                        <span className="wb-row-title font-semibold text-[13.5px] text-wb-text">{skill.name}</span>
                        {skill.version && (
                          <span className="wb-badge is-neutral wb-mono shrink-0">
                            {/^\d/.test(skill.version) ? `v${skill.version}` : skill.version}
                          </span>
                        )}
                        <span className="wb-badge is-accent shrink-0">
                          {skill.source === "local" ? t("skillsCenter.sourceLocal") : t("skillsCenter.sourceInstalled")}
                        </span>
                      </div>
                      <div className="wb-row-desc text-[12px] font-normal text-wb-muted">{cleanDesc(skill.description, noDesc)}</div>
                    </div>
                    <div className="wb-row-actions">
                      {skill.enabled && (
                        <button
                          type="button"
                          className="wb-pill-btn is-compact"
                          onClick={() => void handleUseSkill(skill.name)}
                          title={t("skillsCenter.useTitle", { name: skill.name })}
                        >
                          <ArrowUpRight size={12} />
                          <span>{t("skillsCenter.use")}</span>
                        </button>
                      )}
                      <MacSwitch
                        checked={skill.enabled}
                        disabled={busyKey === skill.name}
                        onCheckedChange={(next) =>
                          void runAction(
                            skill.name,
                            async () => {
                              await coreApi.toggleSkill(skill.name, next);
                              await refreshSkills();
                              addToast(
                                "info",
                                next
                                  ? t("skillsCenter.toggledOn", { name: skill.name })
                                  : t("skillsCenter.toggledOff", { name: skill.name }),
                              );
                            },
                            t("skillsCenter.toggleFailed"),
                          )
                        }
                        ariaLabel={t("skillsCenter.toggleAria", { name: skill.name })}
                      />
                      <button
                        type="button"
                        className="wb-pill-btn is-icon-only is-danger"
                        disabled={busyKey === skill.name}
                        onClick={() => setPendingUninstall(skill.name)}
                        title={t("skillsCenter.uninstallTitle")}
                        aria-label={t("skillsCenter.uninstallTitle")}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <div className="wb-section-head">
              <h2 className="wb-section-title">{t("skillsCenter.localDirsSection")}</h2>
              <button
                type="button"
                className="ml-auto wb-pill-btn is-compact"
                onClick={() => setImportOpen((v) => !v)}
              >
                <FolderPlus size={12.5} />
                <span>{t("skillsCenter.localImport")}</span>
              </button>
            </div>
            {importDirs.length > 0 && (
              <div className="wb-card">
                {importDirs.map((dir) => (
                  <div key={dir} className="wb-row">
                    <div className="wb-row-main">
                      <div className="wb-row-title wb-mono !text-[12px]">{dir}</div>
                    </div>
                    <button
                      type="button"
                      className="wb-pill-btn is-icon-only is-danger"
                      disabled={busyKey === `rm-dir:${dir}`}
                      onClick={() => void handleRemoveLocalDir(dir)}
                      title={t("skillsCenter.removeDirTitle")}
                      aria-label={t("skillsCenter.removeDirTitle")}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {builtin.length > 0 && (
            <section>
              <div className="wb-section-head">
                <h2 className="wb-section-title">{t("skillsCenter.builtinSection")}</h2>
              </div>
              <div className="wb-card">
                {builtin.map((b) => (
                  <div key={`${b.pluginId ?? "builtin"}:${b.name}`} className="wb-row">
                    <span className="w-8 h-8 rounded-[9px] inline-flex items-center justify-center shrink-0 bg-wb-accent-soft text-wb-accent">
                      <Sparkles size={15} />
                    </span>
                    <div className="wb-row-main">
                      <div className="wb-row-title-line">
                        <span className="wb-row-title font-semibold text-[13.5px] text-wb-text">{b.name}</span>
                        <span className="wb-badge is-green shrink-0">
                          {b.source === "plugin" ? t("skillsCenter.sourcePlugin") : t("skillsCenter.sourceBuiltin")}
                        </span>
                      </div>
                      <div className="wb-row-desc text-[12px] font-normal text-wb-muted">{cleanDesc(b.description, noDesc)}</div>
                    </div>
                    <div className="wb-row-actions">
                      <button
                        type="button"
                        className="wb-pill-btn is-compact"
                        onClick={() => void handleUseSkill(b.name)}
                        title={t("skillsCenter.useTitle", { name: b.name })}
                      >
                        <ArrowUpRight size={12} />
                        <span>{t("skillsCenter.use")}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
        )}
      </div>

      <MacDialog
        open={pendingUninstall !== null}
        onOpenChange={(open) => {
          if (!open && !busyKey) setPendingUninstall(null);
        }}
        title={t("skillsCenter.uninstallTitle")}
        closeAriaLabel={t("common.close")}
        maxWidth={420}
        disableDismiss={busyKey !== null && busyKey === pendingUninstall}
        footer={
          <>
            <button
              type="button"
              className="wb-pill-btn is-compact"
              disabled={busyKey !== null && busyKey === pendingUninstall}
              onClick={() => setPendingUninstall(null)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="wb-pill-btn is-compact is-danger"
              disabled={busyKey !== null && busyKey === pendingUninstall}
              onClick={() => void handleConfirmUninstall()}
            >
              {busyKey !== null && busyKey === pendingUninstall ? t("common.deleting") : t("common.delete")}
            </button>
          </>
        }
      >
        <p className="m-0 text-[12.5px] leading-relaxed text-wb-muted">
          {t("skillsCenter.uninstallBody", { name: pendingUninstall ?? "" })}
        </p>
      </MacDialog>
    </div>
  );
}

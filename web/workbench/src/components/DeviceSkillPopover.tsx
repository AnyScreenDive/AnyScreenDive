import { useEffect, useState, type ReactNode } from "react";
import { Popover } from "@base-ui/react/popover";
import { ArrowUpRight, Puzzle, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

export interface PluginSkillItemDTO {
  readonly name: string;
  readonly description?: string | null;
  readonly pluginId?: string | null;
  readonly source?: string | null;
  readonly sourcePath?: string | null;
  readonly bytes?: number;
}

const cleanDesc = (raw?: string | null) =>
  (raw ?? "").replace(/`+([^`]+)`+/g, "$1").replace(/\s+/g, " ").trim();

function formatSkillSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export interface DeviceSkillPopoverProps {
  readonly pluginId: string;
  readonly platform: string;
  readonly onInsertSkill: (skillName: string) => void;
  readonly skills?: readonly PluginSkillItemDTO[];
  readonly onManageSkills?: () => void;
  readonly groupBySource?: boolean;
  readonly renderSkillMeta?: (skill: PluginSkillItemDTO) => ReactNode;
}

export function DeviceSkillPopover({
  pluginId,
  platform,
  onInsertSkill,
  skills: skillsProp,
  onManageSkills,
  groupBySource = false,
  renderSkillMeta,
}: DeviceSkillPopoverProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [fetchedSkills, setFetchedSkills] = useState<PluginSkillItemDTO[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (skillsProp !== undefined) return;
    let cancelled = false;
    setLoading(true);
    void fetch(`/api/v1/skills?pluginId=${encodeURIComponent(pluginId)}`, {
      credentials: "same-origin",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { skills?: PluginSkillItemDTO[] } | null) => {
        if (!cancelled) {
          setFetchedSkills(Array.isArray(data?.skills) ? data.skills : []);
        }
      })
      .catch(() => {
        if (!cancelled) setFetchedSkills([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pluginId, open, skillsProp]);

  const skills = skillsProp ?? fetchedSkills;
  const isLoading = skillsProp === undefined && loading;
  const totalCount = skills.length;
  const handleSelect = (name: string) => {
    setOpen(false);
    onInsertSkill(name);
  };
  const sourceLabelFor = (source?: string | null) => {
    if (source === "builtin") return t("skills.sourceBuiltin", "Built-in");
    if (!source || source === "plugin") return t("skills.sourcePlugin", "Plugin");
    return source;
  };
  const renderSkillButton = (sk: PluginSkillItemDTO) => {
    const desc = cleanDesc(sk.description);
    const sizeText = formatSkillSize(sk.bytes);
    const sourceLabel = sourceLabelFor(sk.source);
    return (
      <button
        key={`${sk.pluginId ?? pluginId}:${sk.source ?? ""}:${sk.name}`}
        type="button"
        className="appearance-none w-full text-left flex items-start gap-2 px-2 py-1.5 rounded-[7px] border-0 bg-transparent hover:bg-wb-hover cursor-pointer transition-colors"
        onClick={() => handleSelect(sk.name)}
      >
        <span className="w-[22px] h-[22px] mt-0.5 rounded-[6px] inline-flex items-center justify-center shrink-0 bg-wb-accent-soft text-wb-accent">
          <Sparkles size={12} />
        </span>
        <span className="flex-1 min-w-0 flex flex-col gap-0.5">
          <span className="flex items-center gap-1.5 min-w-0">
            <span className="wb-mono text-[12px] font-semibold text-wb-text truncate">
              {sk.name}
            </span>
            <span className="wb-badge is-green shrink-0">{sourceLabel}</span>
            {renderSkillMeta?.(sk)}
          </span>
          {desc ? (
            <span className="text-[11px] leading-[1.35] text-wb-muted line-clamp-2">
              {desc}
            </span>
          ) : (
            <span className="text-[10.5px] text-wb-faint wb-mono truncate">
              SKILL.md{sizeText ? ` · ${sizeText}` : ""}
            </span>
          )}
        </span>
      </button>
    );
  };
  const groupedSkills = groupBySource
    ? Array.from(
        skills.reduce<Map<string, { label: string; items: PluginSkillItemDTO[] }>>((acc, sk) => {
          const key = sk.source || "plugin";
          const existing = acc.get(key);
          if (existing) existing.items.push(sk);
          else acc.set(key, { label: sourceLabelFor(sk.source), items: [sk] });
          return acc;
        }, new Map()).values(),
      )
    : null;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className={`wb-pill-btn is-compact wb-tabular shrink-0 active:scale-[0.97]${open ? " !border-wb-accent" : ""}`}
        title={t("skills.insertTooltip", "Insert skill into composer")}
        aria-label={
          totalCount > 0
            ? t("skills.buttonCountAria", { count: totalCount, defaultValue: `${totalCount} skills available` })
            : t("skills.buttonLabel", "Skills")
        }
      >
        <Puzzle size={12} />
        <span className="hidden @[480px]:inline">
          {totalCount > 0
            ? t("skills.buttonCount", { count: totalCount, defaultValue: `Skills ${totalCount}` })
            : t("skills.buttonLabel", "Skills")}
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[1060] outline-none">
          <Popover.Popup
            className="w-[308px] max-w-[calc(100vw-24px)] flex flex-col rounded-[11px] overflow-hidden text-wb-text border-[0.75px] border-wb-pill-border outline-none"
            aria-label={t("skills.popoverAria", "Device skills")}
            style={{
              backgroundColor: "var(--wb-popover-bg)",
              boxShadow: "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-popover)",
            }}
          >
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b-[0.5px] border-wb-sep bg-wb-subtle">
              <span className="text-[12px] font-semibold truncate">
                {t("skills.popoverTitle", { platform: platform || pluginId, defaultValue: `Skills (${platform || pluginId})` })}
              </span>
              <span className="text-[10.5px] text-wb-muted whitespace-nowrap shrink-0">
                {t("skills.clickToInsert", "Click to insert /skill")}
              </span>
            </div>

            <div className="wb-scroll-hidden max-h-[300px] overflow-y-auto p-1.5 flex flex-col gap-0.5">
              {isLoading && totalCount === 0 ? (
                <div className="px-3 py-5 text-center text-[12px] text-wb-muted">
                  {t("common.loading", "Loading…")}
                </div>
              ) : totalCount === 0 ? (
                <div className="px-3 py-5 text-center text-[12px] text-wb-muted">
                  {t("skills.empty", "No skills registered for this device.")}
                </div>
              ) : groupedSkills ? (
                groupedSkills.map((group) => (
                  <div key={group.label} className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1.5 pb-0.5 text-[10.5px] font-semibold uppercase tracking-[0.04em] text-wb-faint">
                      {group.label}
                    </div>
                    {group.items.map(renderSkillButton)}
                  </div>
                ))
              ) : (
                skills.map(renderSkillButton)
              )}
            </div>
            {onManageSkills && (
              <div className="p-1.5 border-t-[0.5px] border-wb-sep bg-wb-subtle">
                <button
                  type="button"
                  className="appearance-none w-full flex items-center justify-between px-2.5 py-1.5 rounded-[7px] border-0 bg-transparent hover:bg-wb-hover text-[12px] font-medium text-wb-accent-text cursor-pointer transition-colors"
                  onClick={() => {
                    setOpen(false);
                    onManageSkills();
                  }}
                >
                  <span>{t("skills.manageAll", "Manage skills")}</span>
                  <ArrowUpRight size={13} />
                </button>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

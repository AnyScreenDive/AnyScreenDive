import { FileText, Languages, MessageSquare, Monitor, Moon, Puzzle, Settings, Smartphone, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import { useWorkbenchStore, type ThemePreference } from "../store/workbenchStore.ts";
import { AnyScreenDiveOrbLogo, LiveStatusDot } from "./OrbLogo.tsx";

const THEME_CYCLE: readonly ThemePreference[] = ["system", "light", "dark"];

export function Sidebar() {
  const { t } = useTranslation();
  const extension = useWorkbenchExtension();
  const { route, capabilities, devices, skills, themePref, language, setThemePref, setLanguage, navigate } = useWorkbenchStore();
  const runningTotal = devices.filter((d) => d.state !== "offline").length;
  const activeNav =
    route.page === "history"
      ? "history"
      : route.page === "skills"
        ? "skills"
        : route.page === "reports"
          ? "reports"
          : route.page === "settings"
            ? "settings"
            : "devices";
  const navItems = [
    { page: "devices" as const, label: t("nav.devices"), iconBg: "#0A84FF", icon: <Smartphone size={13} strokeWidth={2} className="text-white" />, count: devices.length },
    { page: "history" as const, label: t("nav.history"), iconBg: "#30D158", icon: <MessageSquare size={13} strokeWidth={2} className="text-white" />, count: 0 },
    { page: "skills" as const, label: t("nav.skills"), iconBg: "#AF52DE", icon: <Puzzle size={13} strokeWidth={2} className="text-white" />, count: skills.installed.length },
    { page: "reports" as const, label: t("nav.reports"), iconBg: "#5E5CE6", icon: <FileText size={13} strokeWidth={2} className="text-white" />, count: 0 },
    { page: "settings" as const, label: t("nav.settings"), iconBg: "#6E737D", icon: <Settings size={13} strokeWidth={2} className="text-white" />, count: 0 },
  ];

  const nextLang = language === "en" ? "zh-CN" : "en";
  const nextTheme = THEME_CYCLE[(THEME_CYCLE.indexOf(themePref) + 1) % THEME_CYCLE.length] ?? "system";
  const ThemeIcon = themePref === "dark" ? Moon : themePref === "light" ? Sun : Monitor;
  const themeLabel =
    themePref === "dark" ? t("settings.themeDark") : themePref === "light" ? t("settings.themeLight") : t("settings.themeSystem");

  return (
    <aside
      className="wb-sidebar w-[172px] min-w-[152px] max-w-[196px] h-full flex flex-col shrink-0 border-r-[0.5px] border-wb-sep"
      style={{ background: "var(--wb-surface-sidebar)", backdropFilter: "var(--wb-glass-filter)", WebkitBackdropFilter: "var(--wb-glass-filter)" }}
      aria-label={t("nav.ariaLabel")}
    >
      <div className="wb-sidebar-drag-spacer hidden" aria-hidden="true" />
      <div className="wb-sidebar-brand flex items-center gap-2 px-3 pt-[13px] pb-2.5">
        {extension?.brand?.logo ?? <AnyScreenDiveOrbLogo size={22} />}
        <span className="text-[13.5px] font-semibold tracking-[-0.015em] truncate">
          {extension?.brand?.name ?? t("brand.name")}
        </span>
      </div>
      <nav className="flex-1 px-2 py-1 flex flex-col gap-0.5 overflow-y-auto wb-scroll-hidden">
        {navItems.map((item) => {
          const active = activeNav === item.page;
          return (
            <button
              key={item.page}
              type="button"
              className={`appearance-none border-0 flex items-center gap-[9px] w-full px-2.5 py-[6px] rounded-[7px] cursor-pointer text-[13px] tracking-[-0.13px] text-left transition-[background-color,color,transform] duration-150 active:scale-[0.98] active:opacity-90 ${
                active ? "bg-wb-accent-soft text-wb-text font-medium" : "bg-transparent text-wb-muted hover:bg-wb-hover hover:text-wb-text"
              }`}
              onClick={() => navigate({ page: item.page })}
            >
              <span
                className="w-[22px] h-[22px] rounded-[6px] inline-flex items-center justify-center shrink-0 shadow-[0_1px_2px_rgba(0,0,0,0.12),inset_0_0.5px_0_rgba(255,255,255,0.28)]"
                style={{ backgroundColor: item.iconBg }}
              >
                {item.icon}
              </span>
              <span className="truncate">{item.label}</span>
              {item.count > 0 && (
                <span className="ml-auto text-[11px] font-medium wb-tabular px-1.5 py-px rounded-full text-wb-muted bg-wb-subtle">
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>
      <div className="px-2 pb-1.5 flex flex-col gap-0.5">
        <button
          type="button"
          className="appearance-none border-0 bg-transparent hover:bg-wb-hover text-wb-muted hover:text-wb-text flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[7px] cursor-pointer text-[11.5px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.98]"
          onClick={() => setThemePref(nextTheme)}
          title={t("settings.themeLabel")}
        >
          <ThemeIcon size={13} />
          <span className="truncate">{themeLabel}</span>
        </button>
        <button
          type="button"
          className="appearance-none border-0 bg-transparent hover:bg-wb-hover text-wb-muted hover:text-wb-text flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[7px] cursor-pointer text-[11.5px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.98]"
          onClick={() => setLanguage(nextLang)}
          title={t("common.language")}
        >
          <Languages size={13} />
          <span>{language === "en" ? t("common.langEn") : t("common.langZh")}</span>
        </button>
      </div>
      <div className="h-9 px-3 flex items-center gap-[7px] shrink-0 border-t-[0.5px] border-wb-sep bg-wb-bar">
        <LiveStatusDot color={runningTotal > 0 ? "var(--wb-green)" : "var(--wb-text-tertiary)"} isActive={runningTotal > 0} />
        <span className="text-[11px] font-medium wb-tabular truncate text-wb-muted">
          {runningTotal > 0 ? t("nav.runningCount", { count: runningTotal }) : t("nav.idleStatus")}
        </span>
        {(extension?.brand?.devBadge ?? capabilities?.channel === "dev") && (
          <span
            className="ml-auto text-[9px] font-bold tracking-[0.35px] text-white px-[5.5px] py-[1.5px] rounded-full shrink-0 bg-wb-orange border-[0.5px] border-white/25"
            title={t("brand.devTitle")}
          >
            {t("brand.devBadge")}
          </span>
        )}
      </div>
    </aside>
  );
}

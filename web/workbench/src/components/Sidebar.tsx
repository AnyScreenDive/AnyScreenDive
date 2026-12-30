import { FileText, Languages, MessageSquare, Settings, Smartphone } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { BrandLogo, LiveStatusDot } from "./BrandLogo.tsx";

export function Sidebar() {
  const { t } = useTranslation();
  const { route, capabilities, devices, language, setLanguage, navigate } = useWorkbenchStore();
  const onlineCount = devices.filter((d) => d.state !== "offline").length;

  const activeNav =
    route.page === "history"
      ? "history"
      : route.page === "reports"
        ? "reports"
        : route.page === "settings"
          ? "settings"
          : "devices";

  const navItems = [
    { page: "devices" as const, label: t("nav.devices"), icon: <Smartphone size={14} strokeWidth={1.85} />, count: devices.length },
    { page: "history" as const, label: t("nav.history"), icon: <MessageSquare size={14} strokeWidth={1.85} />, count: 0 },
    { page: "reports" as const, label: t("nav.reports"), icon: <FileText size={14} strokeWidth={1.85} />, count: 0 },
    { page: "settings" as const, label: t("nav.settings"), icon: <Settings size={14} strokeWidth={1.85} />, count: 0 },
  ];

  const nextLang = language === "en" ? "zh-CN" : "en";

  return (
    <aside
      className="w-[172px] min-w-[152px] max-w-[196px] h-full flex flex-col shrink-0 border-r-[0.5px] border-wb-sep"
      style={{
        background: "var(--wb-surface-sidebar)",
        backdropFilter: "var(--wb-glass-filter)",
        WebkitBackdropFilter: "var(--wb-glass-filter)",
      }}
      aria-label={t("nav.ariaLabel")}
    >
      <div className="flex items-center gap-2 px-3 pt-3.5 pb-2.5">
        <BrandLogo size={22} />
        <span className="text-[13px] font-semibold tracking-[-0.015em] truncate">{t("brand.name")}</span>
      </div>

      <nav className="flex-1 px-2 py-1 flex flex-col gap-0.5 overflow-y-auto wb-scroll-hidden">
        {navItems.map((item) => {
          const active = activeNav === item.page;
          return (
            <button
              key={item.page}
              type="button"
              className={`appearance-none border-0 flex items-center gap-2.5 w-full px-2.5 py-[6.5px] rounded-[7px] cursor-pointer text-[13px] text-left transition ${
                active
                  ? "bg-wb-accent-soft text-wb-text font-medium"
                  : "bg-transparent text-wb-muted hover:bg-wb-hover hover:text-wb-text"
              }`}
              onClick={() => navigate({ page: item.page })}
            >
              <span className={`inline-flex items-center justify-center shrink-0 ${active ? "text-wb-accent" : "text-wb-muted"}`}>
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

      <div className="px-2 pb-1.5">
        <button
          type="button"
          className="appearance-none border-0 bg-transparent hover:bg-wb-hover text-wb-muted hover:text-wb-text flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[7px] cursor-pointer text-[11.5px] font-medium transition"
          onClick={() => setLanguage(nextLang)}
          title={t("common.language")}
        >
          <Languages size={13} />
          <span>{language === "en" ? t("common.langZh") : t("common.langEn")}</span>
        </button>
      </div>

      <div className="h-9 px-3 flex items-center gap-2 shrink-0 border-t-[0.5px] border-wb-sep bg-wb-bar">
        <LiveStatusDot
          color={onlineCount > 0 ? "var(--wb-green)" : "var(--wb-text-tertiary)"}
          isActive={onlineCount > 0}
        />
        <span className="text-[11px] font-medium wb-tabular truncate text-wb-muted">
          {onlineCount > 0 ? t("nav.runningCount", { count: onlineCount }) : t("nav.idleStatus")}
        </span>
        {capabilities?.channel === "dev" && (
          <span
            className="ml-auto text-[9px] font-bold tracking-[0.35px] text-white px-1.5 py-[1.5px] rounded-full shrink-0 bg-wb-orange"
            title={t("brand.devTitle")}
          >
            {t("brand.devBadge")}
          </span>
        )}
      </div>
    </aside>
  );
}

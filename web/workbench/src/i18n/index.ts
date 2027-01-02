import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./en.ts";
import { zhCN } from "./zh-CN.ts";

export type SupportedLocale = "en" | "zh-CN";

const LANG_STORAGE_KEY = "anyscreendive.lang";

function normalizeLocale(raw?: string | null): SupportedLocale | null {
  const val = raw?.trim().toLowerCase();
  if (!val) return null;
  if (val === "zh" || val.startsWith("zh-")) return "zh-CN";
  if (val === "en" || val.startsWith("en-")) return "en";
  return null;
}

function readInitialLocale(): SupportedLocale {
  try {
    if (typeof window !== "undefined") {
      const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
      if (fromQuery) return fromQuery;
    }
    const saved = normalizeLocale(localStorage.getItem(LANG_STORAGE_KEY));
    if (saved) return saved;
  } catch {
    /* ignore storage restrictions */
  }
  if (typeof navigator !== "undefined") {
    const fromNav = normalizeLocale(navigator.language);
    if (fromNav) return fromNav;
  }
  return "en";
}

const initialLocale = readInitialLocale();
if (typeof document !== "undefined") {
  document.documentElement.lang = initialLocale;
}

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    "zh-CN": { translation: zhCN },
  },
  lng: initialLocale,
  fallbackLng: "en",
  showSupportNotice: false,
  interpolation: { escapeValue: false },
});

export function setAppLanguage(lang: SupportedLocale): void {
  void i18n.changeLanguage(lang);
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    /* ignore */
  }
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang;
  }
}

export function getAppLanguage(): SupportedLocale {
  return i18n.language === "zh-CN" ? "zh-CN" : "en";
}

export function hasExplicitLocalePreference(): boolean {
  try {
    if (typeof window !== "undefined") {
      const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
      if (fromQuery) return true;
    }
    return normalizeLocale(localStorage.getItem(LANG_STORAGE_KEY)) !== null;
  } catch {
    return false;
  }
}

export function applyI18nOverrides(
  overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
): void {
  if (!overrides) return;
  for (const [lng, bundle] of Object.entries(overrides)) {
    if (bundle && typeof bundle === "object") {
      i18n.addResourceBundle(lng, "translation", bundle, true, true);
    }
  }
}

export { i18n };

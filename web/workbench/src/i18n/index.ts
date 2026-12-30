import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./en.ts";
import { zhCN } from "./zh-CN.ts";

export type SupportedLocale = "en" | "zh-CN";

const LANG_STORAGE_KEY = "anyscreendive.lang";

function readInitialLocale(): SupportedLocale {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch {
    /* ignore storage restrictions */
  }
  return "en";
}

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    "zh-CN": { translation: zhCN },
  },
  lng: readInitialLocale(),
  fallbackLng: "en",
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

export { i18n };

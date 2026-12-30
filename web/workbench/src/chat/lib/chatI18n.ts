import { useTranslation } from "react-i18next";
import { i18n } from "../../i18n/index.ts";

export function isChatZh(): boolean {
  return (i18n.language || "en").toLowerCase().startsWith("zh");
}

export function chatPick(en: string, zh: string): string {
  return isChatZh() ? zh : en;
}

export function useChatLang(): { isZh: boolean; pick: (en: string, zh: string) => string } {
  const { i18n: active } = useTranslation();
  const isZh = (active.language || "en").toLowerCase().startsWith("zh");
  return { isZh, pick: (en, zh) => (isZh ? zh : en) };
}

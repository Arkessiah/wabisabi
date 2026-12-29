import { configManager } from "../config/index.js";

/** Spanish unless the user's language is English. */
export function tr(es: string, en: string): string {
  const { locale } = configManager.getMerged();
  const language = locale === "auto" ? Intl.DateTimeFormat().resolvedOptions().locale : locale;
  return language.startsWith("en") ? en : es;
}

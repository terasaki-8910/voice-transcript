import { LANGUAGE_OPTIONS } from "../features/preferences/VoiceInputSettingsContext";
import type { TranslationKey } from "../i18n/translations";

const names = ["japanese", "english", "chinese", "korean", "spanish", "french", "german"];

// Whisper can return an ISO code or an English name, regardless of UI locale.
export function languageLabel(value: string, t: (key: TranslationKey) => string): string {
  const normalized = value.trim().toLowerCase();
  const index = LANGUAGE_OPTIONS.findIndex((option, i) => option.code === normalized || names[i] === normalized);
  if (index >= 0) return t(LANGUAGE_OPTIONS[index].labelKey);
  const unknown = value.trim();
  return unknown.length ? unknown[0].toUpperCase() + unknown.slice(1) : unknown;
}

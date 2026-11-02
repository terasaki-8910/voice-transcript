import { describe, expect, it } from "vitest";
import { languageLabel } from "../../src/lib/languageLabel";
import { translations } from "../../src/i18n/translations";

describe("languageLabel", () => {
  it("maps codes and Whisper names case insensitively", () => {
    const t = (key: keyof typeof translations.en) => translations.ja[key];
    expect(languageLabel("JA", t)).toBe("日本語");
    expect(languageLabel("japanese", t)).toBe("日本語");
    expect(languageLabel("ENGLISH", t)).toBe("英語");
    expect(languageLabel("zh", t)).toBe("中国語");
    expect(languageLabel("Korean", t)).toBe("韓国語");
    expect(languageLabel("SPANISH", t)).toBe("スペイン語");
    expect(languageLabel("fr", t)).toBe("フランス語");
    expect(languageLabel("German", t)).toBe("ドイツ語");
  });

  it("capitalizes an unknown value", () => {
    expect(languageLabel("portuguese", (key) => translations.en[key])).toBe("Portuguese");
  });
});

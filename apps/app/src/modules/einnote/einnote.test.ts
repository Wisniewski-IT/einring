import { describe, expect, it } from "vitest";
import de from "./i18n/de.json";
import en from "./i18n/en.json";
import fr from "./i18n/fr.json";
import ru from "./i18n/ru.json";

describe("einnote module surface", () => {
  it("has matching de/en/ru/fr translation keys", () => {
    for (const bundle of [de, ru, fr]) {
      expect(Object.keys(bundle).sort()).toEqual(Object.keys(en).sort());
    }
  });

  it("does not expose a raw-source mode switch", async () => {
    const source = await import("./NoteEditor?raw");
    expect(String(source.default)).not.toContain('mode: "source"');
    expect(String(source.default)).not.toContain('setMode("source")');
  });
});

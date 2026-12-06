import { describe, expect, it } from "vitest";
import { appModules } from "..";
import { passmanTags } from "./PassmanPage";

describe("passman module activation", () => {
  it("is not bundled into the app module registry", () => {
    expect(appModules.some((m) => m.id === "passman")).toBe(false);
  });
});

describe("passmanTags", () => {
  it("normalizes every observed Passman tag shape", () => {
    expect(passmanTags([{ text: "a" }, { text: "b" }])).toEqual(["a", "b"]);
    // PHP assoc-array serialization: single tag / non-sequential indices → object.
    expect(passmanTags({ text: "solo" })).toEqual(["solo"]);
    expect(passmanTags({ "0": { text: "a" }, "2": { text: "b" } })).toEqual(["a", "b"]);
    // JSON string variants.
    expect(passmanTags('[{"text":"x"}]')).toEqual(["x"]);
    expect(passmanTags("plain")).toEqual(["plain"]);
    // Plain strings mixed into the array.
    expect(passmanTags(["a", { text: "b" }])).toEqual(["a", "b"]);
    expect(passmanTags(undefined)).toEqual([]);
    expect(passmanTags({})).toEqual([]);
    expect(passmanTags([])).toEqual([]);
  });
});

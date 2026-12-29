import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { connect, testApp, testEnv } from "./test-utils.js";

describe("passman", () => {
  it("is disabled for every build", async () => {
    const { app, auth, store, secrets } = await testApp();
    connect(store, secrets);
    for (const url of ["/api/passman/vaults", "/api/passman/vaults/GUID-1"]) {
      expect((await app.inject({ method: "GET", url, headers: auth })).statusCode).toBe(404);
    }
    const mods = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(mods.json().modules.some((m: { id: string }) => m.id === "passman")).toBe(false);
  });

  it("stays disabled when MODULES lists it explicitly", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), MODULES: "passman" }),
    });
    expect(
      (await app.inject({ method: "GET", url: "/api/passman/vaults", headers: auth })).statusCode,
    ).toBe(404);
    const mods = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(mods.json().modules).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { testApp, testEnv } from "./test-utils.js";

describe("module framework", () => {
  it("GET /api/modules lists enabled modules and their service deps", async () => {
    const { app, auth } = await testApp();
    const res = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      modules: [
        { id: "einhub", version: "0.1.0", requires: [] },
        { id: "tables", version: "0.1.0", requires: ["nextcloud"] },
        { id: "aufmass", version: "0.3.8", requires: ["nextcloud"] },
        { id: "monitor", version: "0.1.0", requires: ["nextcloud"] },
        { id: "wiki", version: "0.1.0", requires: ["nextcloud"] },
        { id: "csv-manager", version: "0.1.0", requires: [] },
        { id: "einchat", version: "0.1.0", requires: [] },
        { id: "einchat-mcp", version: "0.1.0", requires: [] },
        { id: "yamtrack", version: "0.1.0", requires: [] },
        { id: "audiobookshelf", version: "0.1.0", requires: [] },
        { id: "navidrome", version: "0.1.0", requires: [] },
        { id: "einmusic", version: "0.1.0", requires: [] },
        { id: "musicdl", version: "0.1.0", requires: [] },
        { id: "trek", version: "0.1.0", requires: [] },
        { id: "email", version: "0.1.0", requires: [] },
        { id: "gotify", version: "0.1.0", requires: [] },
        { id: "gitlab", version: "0.2.0", requires: [] },
        { id: "github", version: "0.1.0", requires: [] },
        { id: "authentik", version: "0.1.0", requires: [] },
        { id: "nextcloud", version: "0.1.0", requires: ["nextcloud"] },
        { id: "settings", version: "0.1.0", requires: [] },
        { id: "talk", version: "0.1.0", requires: ["nextcloud"] },
        { id: "matrix", version: "0.1.0", requires: [] },
        { id: "eindav", version: "0.1.0", requires: ["nextcloud"] },
        { id: "recipes", version: "0.1.0", requires: ["nextcloud"] },
        { id: "school", version: "0.1.0", requires: [] },
        { id: "stalwart", version: "0.1.0", requires: [] },
        { id: "postges", version: "0.1.0", requires: [] },
        { id: "itsaplan", version: "0.1.0", requires: [] },
        { id: "eintime", version: "0.1.0", requires: [] },
        { id: "einpill", version: "0.6.0", requires: [] },
        { id: "einnote", version: "0.3.0", requires: [] },
        { id: "transcribe", version: "0.1.0", requires: [] },
      ],
      requiredServices: ["nextcloud"],
    });
  });

  it("MODULES disables unlisted modules' routes and registry entries", async () => {
    const { app, auth } = await testApp({ config: loadConfig({ ...testEnv(), MODULES: "" }) });
    expect(
      (await app.inject({ method: "GET", url: "/api/tables", headers: auth })).statusCode,
    ).toBe(404);
    const mods = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(mods.json()).toEqual({ modules: [], enabled: [], requiredServices: [] });
  });

  it("MODULE_<ID>_TITLE surfaces as title on /api/modules (D67)", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), MODULE_TALK_TITLE: "Werkstatt-Chat" }),
    });
    const res = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    const talk = res.json().modules.find((m: { id: string; title?: string }) => m.id === "talk");
    expect(talk.title).toBe("Werkstatt-Chat");
    const einhub = res
      .json()
      .modules.find((m: { id: string; title?: string }) => m.id === "einhub");
    expect(einhub.title).toBeUndefined();
  });

  it("MODULES echoes the enabled set and tolerates app-only ids", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), MODULES: "aufmass,pdf" }),
    });
    const mods = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(mods.json()).toEqual({
      modules: [{ id: "aufmass", version: "0.3.8", requires: ["nextcloud"] }],
      enabled: ["aufmass", "pdf"],
      requiredServices: ["nextcloud"],
    });
  });

  it("keeps requiredServices when hasAccess hides the only consuming module", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({
        ...testEnv(),
        MODULES: "aufmass",
        MODULE_AUFMASS_APPLICATION_ID: "9",
      }),
    });
    const mods = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(mods.json()).toEqual({
      modules: [],
      enabled: ["aufmass"],
      requiredServices: ["nextcloud"],
    });
  });

  it("MODULES rejects unknown ids at startup", async () => {
    await expect(
      testApp({ config: loadConfig({ ...testEnv(), MODULES: "aufmass,bogus" }) }),
    ).rejects.toThrow(/Unknown modules in MODULES: bogus/);
  });

  it("fails startup when an enabled module's env config is invalid", async () => {
    await expect(
      testApp({
        config: loadConfig({ ...testEnv(), MODULE_TABLES_APPLICATION_ID: "abc" }),
      }),
    ).rejects.toThrow(/Invalid config for module "tables"/);
  });

  it("boots with an empty MODULE_TABLES_APPLICATION_ID and reports not-configured", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), MODULE_TABLES_APPLICATION_ID: "" }),
    });
    const res = await app.inject({ method: "GET", url: "/api/tables", headers: auth });
    expect(res.statusCode).toBe(424);
    expect(res.json().error).toMatch(/not configured/);
  });

  it("ignores invalid module env when the module is disabled", async () => {
    const env = testEnv();
    delete env.MODULE_TABLES_APPLICATION_ID;
    const { app, auth } = await testApp({ config: loadConfig({ ...env, MODULES: "" }) });
    const res = await app.inject({ method: "GET", url: "/api/modules", headers: auth });
    expect(res.statusCode).toBe(200);
  });

  it("unknown MODULES entries fail fast", async () => {
    await expect(
      testApp({ config: loadConfig({ ...testEnv(), MODULES: "tables,nope" }) }),
    ).rejects.toThrow(/Unknown modules in MODULES: nope/);
  });
});

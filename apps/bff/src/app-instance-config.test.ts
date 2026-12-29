import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { testApp, testEnv } from "./test-utils.js";

describe("instance config", () => {
  it("serves the instance name and OIDC client settings without auth", async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: "GET", url: "/api/config" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      name: "Einring",
      nav: true,
      authentik: {
        issuer: "https://auth.test/application/o/einring/",
        clientId: "einring-client",
      },
    });
  });

  it("exposes whitelabel tagline and css vars when configured", async () => {
    const { app } = await testApp({
      config: loadConfig({
        ...testEnv(),
        INSTANCE_NAME: "Portal",
        INSTANCE_TAGLINE: "",
        INSTANCE_CSS_VARS: '{"--accent-base":"#b91c1c","--accent-subtle":"#fee2e2"}',
      }),
    });
    const res = await app.inject({ method: "GET", url: "/api/config" });
    expect(res.json()).toEqual({
      name: "Portal",
      tagline: "",
      cssVars: { "--accent-base": "#b91c1c", "--accent-subtle": "#fee2e2" },
      nav: true,
      authentik: {
        issuer: "https://auth.test/application/o/einring/",
        clientId: "einring-client",
      },
    });
  });

  it("exposes the named theme when INSTANCE_THEME is set", async () => {
    const { app } = await testApp({
      config: loadConfig({ ...testEnv(), INSTANCE_THEME: "wuttke" }),
    });
    const res = await app.inject({ method: "GET", url: "/api/config" });
    expect(res.json()).toEqual({
      name: "Einring",
      nav: true,
      authentik: {
        issuer: "https://auth.test/application/o/einring/",
        clientId: "einring-client",
      },
      theme: expect.objectContaining({
        light: expect.objectContaining({ "--accent-base": "#1e73be" }),
        dark: expect.objectContaining({ "--surface-base": "#000000" }),
      }),
    });
  });

  it("exposes nav:false when EINRING_NAV disables module discovery (D68)", async () => {
    const { app } = await testApp({
      config: loadConfig({ ...testEnv(), EINRING_NAV: "false" }),
    });
    const res = await app.inject({ method: "GET", url: "/api/config" });
    expect(res.json().nav).toBe(false);
    // Modules and routes stay reachable — display gate only.
    const modules = await app.inject({ method: "GET", url: "/api/modules" });
    expect([200, 401]).toContain(modules.statusCode);
  });

  it("fails config on an unknown or malformed INSTANCE_THEME", () => {
    expect(() => loadConfig({ ...testEnv(), INSTANCE_THEME: "nope" })).toThrow(
      /INSTANCE_THEME: no theme file for "nope"/,
    );
    expect(() => loadConfig({ ...testEnv(), INSTANCE_THEME: "../etc/passwd" })).toThrow(
      /INSTANCE_THEME/,
    );
  });

  it("fails config on malformed INSTANCE_CSS_VARS", () => {
    expect(() => loadConfig({ ...testEnv(), INSTANCE_CSS_VARS: "not json" })).toThrow(
      /INSTANCE_CSS_VARS/,
    );
    expect(() => loadConfig({ ...testEnv(), INSTANCE_CSS_VARS: '{"color":"red"}' })).toThrow(
      /not a --css-variable/,
    );
    expect(() => loadConfig({ ...testEnv(), INSTANCE_CSS_VARS: '{"--x":"a;</style>"}' })).toThrow(
      /not a safe CSS value/,
    );
  });

  it("injects INSTANCE_NAME into the served index.html title", async () => {
    const dir = await mkdtemp(join(tmpdir(), "einring-static-"));
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><html><head><title>Einring</title></head><body></body></html>",
    );
    const { app } = await testApp({
      config: loadConfig({
        ...testEnv(),
        INSTANCE_NAME: "Mordor <Ops>",
        INSTANCE_CSS_VARS: '{"--accent-base":"#b91c1c"}',
        STATIC_DIR: dir,
      }),
    });
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<title>Mordor &lt;Ops&gt;</title>");
    expect(res.body).toContain("<style>:root{--accent-base:#b91c1c}</style></head>");
    await rm(dir, { recursive: true });
  });

  it("injects theme vars scoped per color scheme into index.html", async () => {
    const dir = await mkdtemp(join(tmpdir(), "einring-static-"));
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><html><head><title>Einring</title></head><body></body></html>",
    );
    const { app } = await testApp({
      config: loadConfig({ ...testEnv(), INSTANCE_THEME: "wuttke", STATIC_DIR: dir }),
    });
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.body).toContain(":root{");
    expect(res.body).toContain("--surface-base:#f5f5f5");
    expect(res.body).toContain('[data-theme="dark"]{');
    expect(res.body).toContain("--surface-base:#000000");
    // SPA fallback gets the same patched document
    const spa = await app.inject({ method: "GET", url: "/wiki" });
    expect(spa.body).toContain("--surface-base:#000000");
    await rm(dir, { recursive: true });
  });
});

/** Fake that also captures the claim code written into the completer's own files. */

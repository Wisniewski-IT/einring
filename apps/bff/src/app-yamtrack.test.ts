import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("yamtrack", () => {
  const ytEnv = { ...testEnv(), MODULE_YAMTRACK_URL: "https://yt.test" };

  const ytFake = (behaviour?: (url: string, init?: RequestInit) => Response | null) =>
    fakeFetch(async (url, init) => {
      const custom = behaviour?.(url, init);
      if (custom) return custom;
      if (url.startsWith("https://yt.test/api/v1/media/")) return json([]);
      return json({ error: `unexpected ${url}` }, 404);
    });

  it("connects, verifies the key, reports status and disconnects per user", async () => {
    let sawKey: string | undefined;
    const { app, auth, store } = await testApp({
      config: loadConfig(ytEnv),
      fetchImpl: ytFake((_url, init) => {
        sawKey = (init?.headers as Record<string, string> | undefined)?.["X-API-Key"];
        return null;
      }),
    });
    const status = await app.inject({ method: "GET", url: "/api/yamtrack/status", headers: auth });
    expect(status.json()).toEqual({ connected: false, url: "https://yt.test" });

    const conn = await app.inject({
      method: "POST",
      url: "/api/yamtrack/credentials",
      headers: auth,
      payload: { apiKey: "yt-secret" },
    });
    expect(conn.statusCode).toBe(200);
    expect(conn.json()).toEqual({ connected: true, url: "https://yt.test" });
    expect(sawKey).toBe("yt-secret");
    // Stored sealed — never in clear, never in a response.
    const row = store.getServiceCredential(TEST_USER.sub, "yamtrack");
    expect(row?.secretSealed).not.toContain("yt-secret");
    expect(JSON.stringify(conn.json())).not.toContain("yt-secret");

    const after = await app.inject({ method: "GET", url: "/api/yamtrack/status", headers: auth });
    expect(after.json()).toEqual({ connected: true, url: "https://yt.test" });

    const del = await app.inject({
      method: "DELETE",
      url: "/api/yamtrack/credentials",
      headers: auth,
    });
    expect(del.json()).toEqual({ connected: false });
    expect(store.getServiceCredential(TEST_USER.sub, "yamtrack")).toBeUndefined();
  });

  it("rejects a bad api key and a missing url", async () => {
    const { app, auth } = await testApp({
      config: loadConfig(ytEnv),
      fetchImpl: fakeFetch(() => json({ detail: "no" }, 401)),
    });
    const bad = await app.inject({
      method: "POST",
      url: "/api/yamtrack/credentials",
      headers: auth,
      payload: { apiKey: "nope" },
    });
    expect(bad.statusCode).toBe(401);
    const noUrl = await app.inject({
      method: "POST",
      url: "/api/yamtrack/credentials",
      headers: auth,
      payload: { apiKey: "x" },
    });
    expect(noUrl.statusCode).toBe(401); // still fails at yamtrack — url came from env
    // Without MODULE_YAMTRACK_URL and no body url → 400.
    const { app: bare, auth: bareAuth } = await testApp();
    const missing = await bare.inject({
      method: "POST",
      url: "/api/yamtrack/credentials",
      headers: bareAuth,
      payload: { apiKey: "x" },
    });
    expect(missing.statusCode).toBe(400);
  });
});

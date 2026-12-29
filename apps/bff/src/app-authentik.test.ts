import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { fakeFetch, json, TEST_USER, testApp } from "./test-utils.js";

describe("authentik", () => {
  const URL_ = "https://auth.example.com";
  const API = `${URL_}/api/v3`;

  function fakeAuthentik(over: Record<string, Response> = {}) {
    const calls: { url: string; auth?: string }[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      calls.push({ url, auth });
      if (over[url]) return over[url];
      if (auth !== "Bearer good-key") return json({ detail: "denied" }, 403);
      if (url === `${API}/core/users/me/`) return json({ username: "frodo", name: "Frodo B." });
      if (url === `${API}/admin/version/`)
        return json({ version_current: "2025.8.1", version_latest: "2025.8.3", outdated: true });
      if (url === `${API}/core/users/?page_size=1`) return json({ pagination: { count: 42 } });
      if (url === `${API}/core/groups/?page_size=1`) return json({ pagination: { count: 7 } });
      if (url === `${API}/core/applications/?page_size=1`)
        return json({ pagination: { count: 12 } });
      if (url === `${API}/outposts/instances/?page_size=1`)
        return json({ pagination: { count: 2 } });
      if (url === `${API}/admin/system_tasks/?page_size=200`)
        return json([
          { full_name: "clean_expired_models", status: "successful" },
          { full_name: "blueprints_discovery", status: "error" },
        ]);
      if (url === `${API}/admin/workers/`) return json([{ worker_id: "w1" }]);
      if (url === `${API}/events/events/?action=login_failed&page_size=1`)
        return json({ pagination: { count: 5 } });
      if (url === `${API}/events/events/?ordering=-created&page_size=10`)
        return json({
          results: [
            {
              action: "login_failed",
              created: "2026-10-18T10:00:00Z",
              app: "authentik.events",
              user: { username: "mallory" },
            },
          ],
        });
      return json({ error: `unexpected ${url}` }, 404);
    });
    return { fetchImpl, calls };
  }

  const connect = (app: FastifyInstance, auth: Record<string, string>, apiKey = "good-key") =>
    app.inject({
      method: "POST",
      url: "/api/authentik/credentials",
      headers: auth,
      payload: { apiKey, url: URL_ },
    });

  it("verifies the token via /core/users/me/ and stores it sealed", async () => {
    const { fetchImpl, calls } = fakeAuthentik();
    const { app, auth, store } = await testApp({ fetchImpl });
    expect((await connect(app, auth)).statusCode).toBe(200);
    expect(calls.find((c) => c.url.endsWith("/core/users/me/"))?.auth).toBe("Bearer good-key");
    const stored = store.getServiceCredential(TEST_USER.sub, "authentik");
    expect(stored?.secretSealed).not.toContain("good-key");
  });

  it("rejects a bad token with 401 and stores nothing", async () => {
    const { app, auth, store } = await testApp({ fetchImpl: fakeAuthentik().fetchImpl });
    expect((await connect(app, auth, "bad")).statusCode).toBe(401);
    expect(store.getServiceCredential(TEST_USER.sub, "authentik")).toBeUndefined();
  });

  it("aggregates the health snapshot; 424 when unconnected", async () => {
    const { app, auth } = await testApp({ fetchImpl: fakeAuthentik().fetchImpl });
    expect(
      (await app.inject({ method: "GET", url: "/api/authentik/health", headers: auth })).statusCode,
    ).toBe(424);
    await connect(app, auth);
    const res = await app.inject({ method: "GET", url: "/api/authentik/health", headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.account).toEqual({ username: "frodo", name: "Frodo B." });
    expect(body.version).toEqual({ current: "2025.8.1", latest: "2025.8.3", outdated: true });
    expect(body.counts).toEqual({ users: 42, groups: 7, applications: 12, outposts: 2 });
    expect(body.workers).toBe(1);
    expect(body.tasks).toEqual({
      total: 2,
      failed: 1,
      failedNames: ["blueprints_discovery"],
    });
    expect(body.events.loginFailedTotal).toBe(5);
    expect(body.events.recent[0]).toMatchObject({
      action: "login_failed",
      user: "mallory",
    });
  });

  it("degrades per-field when the token lacks admin rights", async () => {
    const { app, auth } = await testApp({
      fetchImpl: fakeFetch(async (url, init) => {
        const authz = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (authz !== "Bearer user-token") return json({}, 403);
        if (url.endsWith("/core/users/me/")) return json({ username: "sam" });
        if (url.includes("/admin/")) return json({ detail: "denied" }, 403);
        if (url.endsWith("/core/users/?page_size=1")) return json({ pagination: { count: 3 } });
        return json({ detail: "denied" }, 403);
      }),
    });
    await connect(app, auth, "user-token");
    const res = await app.inject({ method: "GET", url: "/api/authentik/health", headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.account.username).toBe("sam");
    expect(body.version).toBeNull();
    expect(body.counts.users).toBe(3);
    expect(body.counts.groups).toBeNull();
    expect(body.workers).toBeNull();
    expect(body.tasks).toBeNull();
    expect(body.events).toBeNull();
  });
});

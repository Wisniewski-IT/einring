import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("github", () => {
  const URL_ = "https://github.com";
  const API = "https://api.github.com";
  const THREAD = {
    id: "1507",
    unread: true,
    reason: "review_requested",
    updated_at: "2026-10-17T13:00:00Z",
    subject: {
      title: "Wire einhub",
      url: `${API}/repos/wit/einring/pulls/9`,
      type: "PullRequest",
    },
    repository: { full_name: "wit/einring" },
  };

  function fakeGitHub(over: Partial<Record<string, Response>> = {}) {
    const calls: { method: string; url: string; auth?: string }[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      calls.push({ method, url, auth });
      const o = over[`${method} ${url}`];
      if (o) return o;
      if (url === `${API}/user`)
        return auth === "Bearer good-key" ? json({ login: "frodo" }) : json({}, 401);
      if (url.startsWith(`${API}/notifications?`)) return json([THREAD]);
      return json({ error: `unexpected ${method} ${url}` }, 404);
    });
    return { fetchImpl, calls };
  }

  const connect = (app: FastifyInstance, auth: Record<string, string>, apiKey = "good-key") =>
    app.inject({
      method: "POST",
      url: "/api/github/credentials",
      headers: auth,
      payload: { apiKey, url: URL_ },
    });

  it("normalizes path-bearing instance URLs to the host origin", async () => {
    const { fetchImpl } = fakeGitHub();
    const { app, auth, store } = await testApp({ fetchImpl });
    const res = await app.inject({
      method: "POST",
      url: "/api/github/credentials",
      headers: auth,
      payload: { apiKey: "good-key", url: "https://github.com/SomeUser/some-repo" },
    });
    expect(res.statusCode).toBe(200);
    expect(store.getServiceCredential(TEST_USER.sub, "github")?.url).toBe("https://github.com");
  });

  it("verifies the PAT via /user and stores it sealed per sub", async () => {
    const { fetchImpl, calls } = fakeGitHub();
    const { app, auth, store } = await testApp({ fetchImpl });
    const res = await connect(app, auth);
    expect(res.statusCode).toBe(200);
    expect(calls.find((c) => c.url === `${API}/user`)?.auth).toBe("Bearer good-key");
    const stored = store.getServiceCredential(TEST_USER.sub, "github");
    expect(stored?.url).toBe(URL_);
    expect(stored?.secretSealed).not.toContain("good-key");
  });

  it("rejects a bad token with 401 and stores nothing", async () => {
    const { app, auth, store } = await testApp({ fetchImpl: fakeGitHub().fetchImpl });
    expect((await connect(app, auth, "bad")).statusCode).toBe(401);
    expect(store.getServiceCredential(TEST_USER.sub, "github")).toBeUndefined();
  });

  it("lists notification threads with web links, 424s when unconnected", async () => {
    const { app, auth } = await testApp({ fetchImpl: fakeGitHub().fetchImpl });
    expect(
      (await app.inject({ method: "GET", url: "/api/github/notifications", headers: auth }))
        .statusCode,
    ).toBe(424);
    await connect(app, auth);
    const res = await app.inject({
      method: "GET",
      url: "/api/github/notifications",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      notifications: [
        {
          id: "1507",
          unread: true,
          reason: "review_requested",
          title: "Wire einhub",
          type: "PullRequest",
          repo: "wit/einring",
          url: "https://github.com/wit/einring/pulls/9",
          updatedAt: THREAD.updated_at,
        },
      ],
    });
  });

  it("feeds notification threads into einhub", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), MODULE_EINHUB_REFRESH_SECONDS: "0" }),
      fetchImpl: fakeGitHub().fetchImpl,
    });
    await connect(app, auth);
    const feed = await app.inject({
      method: "GET",
      url: "/api/einhub/notifications",
      headers: auth,
    });
    expect(feed.json().notifications[0]).toMatchObject({
      module: "github",
      title: "review_requested: Wire einhub",
      body: "wit/einring · PullRequest",
      at: THREAD.updated_at,
    });
  });

  it("maps a GHES instance url to its /api/v3 base", async () => {
    const ghe = "https://ghe.corp.test";
    const seen: string[] = [];
    const { app, auth } = await testApp({
      fetchImpl: fakeFetch(async (url) => {
        seen.push(url);
        if (url === `${ghe}/api/v3/user`) return json({ login: "frodo" });
        if (url.startsWith(`${ghe}/api/v3/notifications?`)) return json([]);
        return json({}, 404);
      }),
    });
    await app.inject({
      method: "POST",
      url: "/api/github/credentials",
      headers: auth,
      payload: { apiKey: "k", url: ghe },
    });
    expect(seen[0]).toBe(`${ghe}/api/v3/user`);
  });
});

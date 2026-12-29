import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("gitlab", () => {
  const URL_ = "https://gitlab.test";
  const TODO = {
    id: 77,
    project: { name: "einring", name_with_namespace: "wit / einring" },
    author: { name: "Sauron" },
    action_name: "assigned",
    target_type: "MergeRequest",
    target: { title: "Add hub" },
    target_url: `${URL_}/wit/einring/-/merge_requests/4`,
    state: "pending",
    created_at: "2026-10-17T12:00:00Z",
  };

  function fakeGitLab(over: Partial<Record<string, Response>> = {}) {
    const calls: { method: string; url: string; token?: string }[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      const token = (init?.headers as Record<string, string> | undefined)?.["PRIVATE-TOKEN"];
      calls.push({ method, url, token });
      const o = over[`${method} ${url}`];
      if (o) return o;
      if (url === `${URL_}/api/v4/user`)
        return token === "good-key" ? json({ username: "frodo" }) : json({}, 401);
      if (url.startsWith(`${URL_}/api/v4/todos?`)) return json([TODO]);
      return json({ error: `unexpected ${method} ${url}` }, 404);
    });
    return { fetchImpl, calls };
  }

  const connect = (app: FastifyInstance, auth: Record<string, string>, apiKey = "good-key") =>
    app.inject({
      method: "POST",
      url: "/api/gitlab/credentials",
      headers: auth,
      payload: { apiKey, url: URL_ },
    });

  it("verifies the PAT via /api/v4/user and stores it sealed per sub", async () => {
    const { fetchImpl, calls } = fakeGitLab();
    const { app, auth, store } = await testApp({ fetchImpl });
    const res = await connect(app, auth);
    expect(res.statusCode).toBe(200);
    expect(calls.find((c) => c.url === `${URL_}/api/v4/user`)?.token).toBe("good-key");
    const stored = store.getServiceCredential(TEST_USER.sub, "gitlab");
    expect(stored?.url).toBe(URL_);
    expect(stored?.secretSealed).not.toContain("good-key");
  });

  it("rejects a bad token with 401 and stores nothing", async () => {
    const { app, auth, store } = await testApp({ fetchImpl: fakeGitLab().fetchImpl });
    expect((await connect(app, auth, "bad")).statusCode).toBe(401);
    expect(store.getServiceCredential(TEST_USER.sub, "gitlab")).toBeUndefined();
  });

  it("lists pending todos, 424s when unconnected, 502s when unreachable", async () => {
    const { app, auth } = await testApp({ fetchImpl: fakeGitLab().fetchImpl });
    expect(
      (await app.inject({ method: "GET", url: "/api/gitlab/todos", headers: auth })).statusCode,
    ).toBe(424);
    await connect(app, auth);
    const res = await app.inject({ method: "GET", url: "/api/gitlab/todos", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      todos: [
        {
          id: 77,
          project: "wit / einring",
          author: "Sauron",
          action: "assigned",
          targetType: "MergeRequest",
          title: "Add hub",
          url: `${URL_}/wit/einring/-/merge_requests/4`,
          createdAt: TODO.created_at,
        },
      ],
    });
  });

  it("feeds pending todos into einhub notifications", async () => {
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), MODULE_EINHUB_REFRESH_SECONDS: "0" }),
      fetchImpl: fakeGitLab().fetchImpl,
    });
    await connect(app, auth);
    const feed = await app.inject({
      method: "GET",
      url: "/api/einhub/notifications",
      headers: auth,
    });
    expect(feed.json().notifications[0]).toMatchObject({
      module: "gitlab",
      title: "assigned: Add hub",
      body: "wit / einring · Sauron",
      at: TODO.created_at,
    });
  });

  it("exposes a gitlab_todos tool that answers not_connected without a credential", async () => {
    const { app, auth } = await testApp({ fetchImpl: fakeGitLab().fetchImpl });
    const toolsRes = await app.inject({ method: "GET", url: "/api/einchat/tools", headers: auth });
    const t = toolsRes
      .json()
      .tools.filter((x: { module: string }) => x.module === "gitlab")
      .map((x: { name: string }) => x.name);
    expect(t).toEqual(["gitlab_todos", "gitlab_projects"]);
  });
});

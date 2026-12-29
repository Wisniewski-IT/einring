import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { TEST_USER, testApp } from "./test-utils.js";

describe("nextcloud settings", () => {
  const get = (app: FastifyInstance, auth: Record<string, string>) =>
    app.inject({ method: "GET", url: "/api/nextcloud/settings", headers: auth });
  const put = (app: FastifyInstance, auth: Record<string, string>, body: unknown) =>
    app.inject({
      method: "PUT",
      url: "/api/nextcloud/settings",
      headers: auth,
      payload: body as Record<string, unknown>,
    });

  it("returns all-true defaults before any write", async () => {
    const { app, auth } = await testApp();
    const res = await get(app, auth);
    expect(res.statusCode).toBe(200);
    expect(res.json().settings).toEqual({
      monitorTalk: true,
      monitorServer: true,
      tables: true,
      wiki: true,
    });
  });

  it("merges partial writes and keeps them per user", async () => {
    const { app, auth } = await testApp({
      verifyToken: async (token) => (token === "other-token" ? { sub: "other-user" } : TEST_USER),
    });
    const res = await put(app, auth, { tables: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().settings).toMatchObject({ tables: false, wiki: true });
    expect((await get(app, auth)).json().settings.tables).toBe(false);

    const other = await app.inject({
      method: "GET",
      url: "/api/nextcloud/settings",
      headers: { authorization: "Bearer other-token" },
    });
    expect(other.json().settings.tables).toBe(true);
  });

  it("rejects unknown keys and non-boolean values", async () => {
    const { app, auth } = await testApp();
    expect((await put(app, auth, { monitorTalk: "yes" })).statusCode).toBe(400);
    expect((await put(app, auth, { files: true })).statusCode).toBe(400);
  });
});

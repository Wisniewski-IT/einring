import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { testApp } from "./test-utils.js";

describe("settings (module activation)", () => {
  const get = (app: FastifyInstance, auth: Record<string, string>) =>
    app.inject({ method: "GET", url: "/api/settings/modules", headers: auth });
  const put = (app: FastifyInstance, auth: Record<string, string>, body: unknown) =>
    app.inject({
      method: "PUT",
      url: "/api/settings/modules",
      headers: auth,
      payload: body as Record<string, unknown>,
    });

  it("starts empty, persists a disabled set, and replaces it on PUT", async () => {
    const { app, auth } = await testApp();
    expect((await get(app, auth)).json().disabled).toEqual([]);
    const res = await put(app, auth, { disabled: ["wiki", "tables"] });
    expect(res.statusCode).toBe(200);
    expect(res.json().disabled).toEqual(["wiki", "tables"]);
    expect((await get(app, auth)).json().disabled).toEqual(["wiki", "tables"]);
    await put(app, auth, { disabled: [] });
    expect((await get(app, auth)).json().disabled).toEqual([]);
  });

  it("rejects unknown ids, einhub, and non-string entries", async () => {
    const { app, auth } = await testApp();
    expect((await put(app, auth, { disabled: ["nope"] })).statusCode).toBe(400);
    expect((await put(app, auth, { disabled: ["einhub"] })).statusCode).toBe(400);
    expect((await put(app, auth, { disabled: [42] })).statusCode).toBe(400);
    expect((await get(app, auth)).json().disabled).toEqual([]);
  });
});

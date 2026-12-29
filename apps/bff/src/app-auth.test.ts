import { describe, expect, it } from "vitest";
import { TEST_USER, testApp } from "./test-utils.js";

describe("auth", () => {
  it("rejects requests without a bearer token", async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: "GET", url: "/api/me" });
    expect(res.statusCode).toBe(401);
  });

  it("rejects invalid tokens", async () => {
    const { app } = await testApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { authorization: "Bearer nope" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("returns the user for a valid token", async () => {
    const { app, auth } = await testApp();
    const res = await app.inject({ method: "GET", url: "/api/me", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(TEST_USER);
  });

  it("healthz is public", async () => {
    const { app } = await testApp();
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
  });
});

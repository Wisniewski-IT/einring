import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCompositeVerifier, createSessionVerifier } from "./auth.js";
import { loadConfig } from "./config.js";
import { openStore } from "./db.js";
import {
  claimFlow,
  LOGIN_URL,
  nextcloudFlowFake,
  TEST_USER,
  testApp,
  testEnv,
} from "./test-utils.js";

describe("embedded login flow (anonymous)", () => {
  /** App whose verifier accepts the test JWT and real session tokens. */
  async function embeddedApp(
    state: { finished: boolean },
    capture: { code?: string } = {},
    env: Record<string, string> = {},
  ) {
    const store = openStore(":memory:");
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), ...env }),
      store,
      fetchImpl: nextcloudFlowFake(state, capture),
      verifyToken: createCompositeVerifier(async (token) => {
        if (token !== "valid-token") throw new Error("bad token");
        return TEST_USER;
      }, createSessionVerifier(store.getSessionSub)),
    });
    return { app, store, auth };
  }

  it("completes an anonymous flow on poll — session minted without a claim code", async () => {
    const state = { finished: false };
    const capture: { code?: string } = {};
    const { app, store } = await embeddedApp(state, capture);

    let res = await app.inject({ method: "POST", url: "/api/nextcloud/login-flow" });
    const { flow } = res.json() as { flow: string };

    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      payload: { flow },
    });
    expect(res.json()).toEqual({ status: "pending", login: LOGIN_URL });

    state.finished = true;
    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      payload: { flow },
    });
    const body = res.json() as { status: string; sessionToken?: string };
    expect(body.status).toBe("connected");
    expect(body.sessionToken).toBeTruthy();
    // No claim file was written; the credential landed on the flow poll directly.
    expect(capture.code).toBeUndefined();
    expect(store.getCredential("nc:frodo")?.appPasswordSealed).toBeDefined();
    expect(JSON.stringify(body)).not.toContain("your-password");

    const sessionAuth = { authorization: `Bearer ${body.sessionToken}` };
    res = await app.inject({ method: "GET", url: "/api/me", headers: sessionAuth });
    expect(res.json()).toEqual({ sub: "nc:frodo" });
  });

  it("with EMBEDDED_CLAIM_REQUIRED, mints a session only on claim — a flow-id holder gains nothing", async () => {
    const state = { finished: false };
    const capture: { code?: string } = {};
    const { app, store } = await embeddedApp(state, capture, {
      EMBEDDED_CLAIM_REQUIRED: "true",
    });

    let res = await app.inject({ method: "POST", url: "/api/nextcloud/login-flow" });
    expect(res.statusCode).toBe(200);
    const { login, flow } = res.json() as { login: string; flow?: string };
    expect(login).toBe(LOGIN_URL);
    expect(flow).toBeTruthy();
    expect(store.getPendingFlow(`flow:${flow}`)).toBeDefined();

    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      payload: { flow },
    });
    expect(res.json()).toEqual({ status: "pending", login: LOGIN_URL });

    state.finished = true;
    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      payload: { flow },
    });
    // HIGH fix: knowing the flow id yields awaiting_claim, never a session.
    expect(res.json()).toEqual({ status: "awaiting_claim" });
    expect(store.getCredential("nc:frodo")).toBeUndefined();
    expect(capture.code).toMatch(/^\d{6}$/);

    res = await claimFlow(app, flow as string, capture);
    const body = res.json() as { status: string; sessionToken?: string };
    expect(body.status).toBe("connected");
    expect(body.sessionToken).toBeTruthy();
    // The app password never leaves the BFF — not in the session response either.
    expect(JSON.stringify(body)).not.toContain("your-password");

    const sessionAuth = { authorization: `Bearer ${body.sessionToken}` };
    res = await app.inject({ method: "GET", url: "/api/me", headers: sessionAuth });
    expect(res.json()).toEqual({ sub: "nc:frodo" });
    res = await app.inject({
      method: "GET",
      url: "/api/nextcloud/connection",
      headers: sessionAuth,
    });
    expect(res.json()).toEqual({
      status: "connected",
      loginName: "frodo",
      displayName: "Frodo B.",
      server: "https://cloud.test",
    });
    expect(store.getCredential("nc:frodo")?.appPasswordSealed).toBeDefined();
  });

  it("poll without a flow id answers 400; unknown flow id answers 409", async () => {
    const { app } = await embeddedApp({ finished: false });
    let res = await app.inject({ method: "POST", url: "/api/nextcloud/login-flow/poll" });
    expect(res.statusCode).toBe(400);
    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      payload: { flow: "bogus" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("an authed caller's claim binds to their own sub (no session minted)", async () => {
    const state = { finished: true };
    const capture: { code?: string } = {};
    const { app, auth, store } = await embeddedApp(state, capture);
    let res = await app.inject({ method: "POST", url: "/api/nextcloud/login-flow", headers: auth });
    const { flow } = res.json() as { flow: string };
    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      headers: auth,
      payload: { flow },
    });
    expect(res.json()).toEqual({ status: "awaiting_claim" });
    res = await claimFlow(app, flow, capture, auth);
    const body = res.json() as { status: string; sessionToken?: string };
    expect(body.status).toBe("connected");
    expect(body.sessionToken).toBeUndefined();
    expect(store.getCredential(TEST_USER.sub)).toBeDefined();
    expect(store.getCredential("nc:frodo")).toBeUndefined();
  });

  it("disconnecting deletes the session — a dead token gets 401", async () => {
    const state = { finished: true };
    const { app } = await embeddedApp(state);
    const { flow } = (
      await app.inject({ method: "POST", url: "/api/nextcloud/login-flow" })
    ).json() as { flow: string };
    const res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      payload: { flow },
    });
    const sessionAuth = { authorization: `Bearer ${res.json().sessionToken}` };
    expect(
      (await app.inject({ method: "GET", url: "/api/me", headers: sessionAuth })).statusCode,
    ).toBe(200);
    await app.inject({
      method: "DELETE",
      url: "/api/nextcloud/connection",
      headers: sessionAuth,
    });
    expect(
      (await app.inject({ method: "GET", url: "/api/me", headers: sessionAuth })).statusCode,
    ).toBe(401);
  });

  it("serves index.html with frame-ancestors for the configured Nextcloud origin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "einring-static-"));
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><html><head><title>Einring</title></head><body></body></html>",
    );
    const { app } = await testApp({
      config: loadConfig({ ...testEnv(), STATIC_DIR: dir }),
    });
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.headers["content-security-policy"]).toBe(
      "frame-ancestors 'self' https://cloud.test; img-src 'self' data: blob:",
    );
    await rm(dir, { recursive: true });
  });
});

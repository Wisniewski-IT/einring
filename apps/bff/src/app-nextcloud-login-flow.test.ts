import { describe, expect, it } from "vitest";
import {
  claimFlow,
  connect,
  fakeFetch,
  json,
  LOGIN_URL,
  nextcloudFlowFake,
  TEST_USER,
  testApp,
} from "./test-utils.js";

describe("nextcloud login flow", () => {
  it("starts disconnected, stays pending until Nextcloud completes, then is claimed", async () => {
    const state = { finished: false };
    const capture: { code?: string } = {};
    const { app, auth, store } = await testApp({ fetchImpl: nextcloudFlowFake(state, capture) });

    let res = await app.inject({ method: "GET", url: "/api/nextcloud/connection", headers: auth });
    expect(res.json()).toEqual({ status: "disconnected" });

    res = await app.inject({ method: "POST", url: "/api/nextcloud/login-flow", headers: auth });
    const { login, flow } = res.json() as { login: string; flow: string };
    expect(login).toBe(LOGIN_URL);
    expect(flow).toBeTruthy();

    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      headers: auth,
      payload: { flow },
    });
    expect(res.json().status).toBe("pending");

    state.finished = true;
    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      headers: auth,
      payload: { flow },
    });
    expect(res.json()).toEqual({ status: "awaiting_claim" });
    // Poll NEVER hands out the credential — only the completer's code does.
    expect(store.getCredential(TEST_USER.sub)).toBeUndefined();
    expect(capture.code).toMatch(/^\d{6}$/);

    res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/claim",
      headers: auth,
      payload: { flow, code: "000000" },
    });
    expect(res.statusCode).toBe(401);

    res = await claimFlow(app, flow, capture, auth);
    expect(res.json()).toEqual({
      status: "connected",
      loginName: "frodo",
      displayName: "Frodo B.",
      server: "https://cloud.test",
    });
    const stored = store.getCredential(TEST_USER.sub);
    expect(stored?.appPasswordSealed).toBeDefined();
    expect(stored?.appPasswordSealed).not.toContain("your-password");
    expect(JSON.stringify(res.json())).not.toContain("your-password");

    res = await app.inject({ method: "DELETE", url: "/api/nextcloud/connection", headers: auth });
    expect(res.statusCode).toBe(204);
    expect(store.getCredential(TEST_USER.sub)).toBeUndefined();
  });

  it("reports disconnected when a stored app password is rejected upstream", async () => {
    const { app, auth, store, secrets } = await testApp({
      fetchImpl: fakeFetch((url) => {
        if (url === "https://cloud.test/ocs/v2.php/cloud/user") {
          return json({ error: "unauthorized" }, 401);
        }
        return json({ error: `unexpected ${url}` }, 500);
      }),
    });
    connect(store, secrets);

    const res = await app.inject({
      method: "GET",
      url: "/api/nextcloud/connection",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "disconnected" });
    expect(store.getCredential(TEST_USER.sub)).toBeDefined();
  });

  it("does not report connected when validation fails transiently", async () => {
    const { app, auth, store, secrets } = await testApp({
      fetchImpl: fakeFetch((url) => {
        if (url === "https://cloud.test/ocs/v2.php/cloud/user") {
          return json({ error: "upstream broken" }, 500);
        }
        return json({ error: `unexpected ${url}` }, 500);
      }),
    });
    connect(store, secrets);

    const res = await app.inject({
      method: "GET",
      url: "/api/nextcloud/connection",
      headers: auth,
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("nextcloud");
  });

  it("poll without a pending flow answers 409", async () => {
    const { app, auth } = await testApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/nextcloud/login-flow/poll",
      headers: auth,
      payload: { flow: "bogus" },
    });
    expect(res.statusCode).toBe(409);
  });
});

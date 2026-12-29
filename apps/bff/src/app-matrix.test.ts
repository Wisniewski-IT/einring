import { describe, expect, it } from "vitest";
import type { SecretBox } from "./crypto.js";
import type { Store } from "./db.js";
import { fakeFetch, json, TEST_USER, testApp } from "./test-utils.js";

describe("matrix", () => {
  const HS = "https://matrix.test";
  const TOK_SECRET = JSON.stringify({ accessToken: "tok-abc", userId: "@frodo:matrix.test" });

  /** Seed a sealed matrix credential (post-login shape, D52). */
  const seedMatrix = (store: Store, secrets: SecretBox) =>
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "matrix",
      url: HS,
      secretSealed: secrets.seal(TOK_SECRET),
    });

  it("exchanges username+password for an access token on connect", async () => {
    const fetchImpl = fakeFetch((url, init) => {
      if (url === `${HS}/_matrix/client/v3/login` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          type: string;
          user: string;
          password: string;
        };
        expect(body.type).toBe("m.login.password");
        expect(body.user).toBe("frodo");
        return json({ access_token: "tok-abc", user_id: "@frodo:matrix.test", device_id: "DEV" });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    const res = await app.inject({
      method: "POST",
      url: "/api/matrix/credentials",
      headers: auth,
      payload: { username: "frodo", password: "ring", url: HS },
    });
    expect(res.statusCode).toBe(200);
    // The sealed secret is the token — the password is never stored (D52).
    const stored = store.getServiceCredential(TEST_USER.sub, "matrix");
    const opened = secrets.open(stored?.secretSealed ?? "");
    expect(JSON.parse(opened).accessToken).toBe("tok-abc");
    expect(opened).not.toContain("ring");
  });

  it("rejects a bad login without storing anything", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("/_matrix/client/v3/login")) return json({ error: "forbidden" }, 403);
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store } = await testApp({ fetchImpl });
    const res = await app.inject({
      method: "POST",
      url: "/api/matrix/credentials",
      headers: auth,
      payload: { username: "frodo", password: "your-password", url: HS },
    });
    expect(res.statusCode).toBe(401);
    expect(store.getServiceCredential(TEST_USER.sub, "matrix")).toBeUndefined();
  });

  it("424s on all routes when not connected", async () => {
    const { app, auth } = await testApp();
    for (const url of [
      "/api/matrix/me",
      "/api/matrix/rooms",
      "/api/matrix/rooms/!r1:hs/messages",
      "/api/matrix/media?mxc=mxc://s/id",
    ]) {
      expect((await app.inject({ method: "GET", url, headers: auth })).statusCode).toBe(424);
    }
  });

  it("lists joined rooms with resolved names", async () => {
    const fetchImpl = fakeFetch((url, init) => {
      const authz = (init?.headers as Record<string, string> | undefined)?.Authorization;
      expect(authz).toBe("Bearer tok-abc");
      if (url === `${HS}/_matrix/client/v3/joined_rooms`) {
        return json({ joined_rooms: ["!r1:hs", "!r2:hs"] });
      }
      if (url === `${HS}/_matrix/client/v3/rooms/!r1%3Ahs/state/m.room.name`) {
        return json({ name: "Shire" });
      }
      if (url === `${HS}/_matrix/client/v3/rooms/!r2%3Ahs/state/m.room.name`) {
        return json({ error: "no name" }, 404);
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    seedMatrix(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/matrix/rooms", headers: auth });
    expect(res.json().rooms).toEqual([
      { id: "!r1:hs", name: "Shire" },
      { id: "!r2:hs", name: null },
    ]);
    const me = await app.inject({ method: "GET", url: "/api/matrix/me", headers: auth });
    expect(me.json()).toEqual({ userId: "@frodo:matrix.test" });
  });

  it("fetches backwards history and sends text with a txn id", async () => {
    const seen: { method?: string; url: string; body: unknown }[] = [];
    const fetchImpl = fakeFetch((url, init) => {
      seen.push({ method: init?.method, url, body: init?.body });
      if (url.includes("/rooms/!r1%3Ahs/messages?")) {
        return json({
          chunk: [
            {
              event_id: "$e2",
              sender: "@sam:hs",
              origin_server_ts: 200,
              type: "m.room.message",
              content: { msgtype: "m.text", body: "newest" },
            },
          ],
          end: "tok-end",
        });
      }
      if (url.includes("/send/m.room.message/")) {
        return json({ event_id: "$e3" });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    seedMatrix(store, secrets);

    const msgs = await app.inject({
      method: "GET",
      url: "/api/matrix/rooms/!r1:hs/messages",
      headers: auth,
    });
    expect(msgs.statusCode).toBe(200);
    expect(msgs.json().messages[0]).toMatchObject({
      sender: "@sam:hs",
      senderName: "sam",
      msgtype: "m.text",
      body: "newest",
    });
    expect(msgs.json().end).toBe("tok-end");

    const send = await app.inject({
      method: "POST",
      url: "/api/matrix/rooms/!r1:hs/messages",
      headers: auth,
      payload: { text: "hello" },
    });
    expect(send.statusCode).toBe(201);
    const putCall = seen.find((s) => s.method === "PUT");
    const putBody = JSON.parse(String(putCall?.body)) as { msgtype: string; body: string };
    expect(putBody).toEqual({ msgtype: "m.text", body: "hello" });
  });

  it("uploads a file to media/v3 then posts an m.image message", async () => {
    const seen: { method?: string; url: string; body: unknown }[] = [];
    const fetchImpl = fakeFetch((url, init) => {
      seen.push({ method: init?.method, url, body: init?.body });
      if (url.includes("/_matrix/media/v3/upload")) {
        return json({ content_uri: "mxc://hs/media123" });
      }
      if (url.includes("/send/m.room.message/")) {
        return json({ event_id: "$e4" });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    seedMatrix(store, secrets);
    const res = await app.inject({
      method: "POST",
      url: "/api/matrix/rooms/!r1:hs/file?name=pic.png",
      headers: { ...auth, "content-type": "application/octet-stream" },
      payload: Buffer.from("pngdata"),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().mxc).toBe("mxc://hs/media123");
    const sendBody = JSON.parse(String(seen.find((s) => s.url.includes("/send/"))?.body)) as {
      msgtype: string;
      url: string;
      info: { size: number };
    };
    expect(sendBody.msgtype).toBe("m.image");
    expect(sendBody.url).toBe("mxc://hs/media123");
    expect(sendBody.info.size).toBe(7);
  });

  it("proxies mxc media bytes and rejects non-mxc URIs", async () => {
    const PIX = Buffer.from("89504e47", "hex");
    const fetchImpl = fakeFetch((url) => {
      if (url === `${HS}/_matrix/media/v3/download/hs/media123`) {
        return new Response(PIX, { status: 200, headers: { "content-type": "image/png" } });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    seedMatrix(store, secrets);
    const ok = await app.inject({
      method: "GET",
      url: "/api/matrix/media?mxc=mxc://hs/media123",
      headers: auth,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toContain("image/png");
    const bad = await app.inject({
      method: "GET",
      url: "/api/matrix/media?mxc=https://evil.test/x",
      headers: auth,
    });
    expect(bad.statusCode).toBe(400);
  });
});

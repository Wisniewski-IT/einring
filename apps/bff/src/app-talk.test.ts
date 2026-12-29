import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { connect, fakeFetch, json, testApp, testEnv } from "./test-utils.js";

describe("talk", () => {
  const PNG = Buffer.from("89504e470d0a1a0a", "hex"); // PNG magic

  it("answers 424 when Nextcloud is not connected", async () => {
    const { app, auth } = await testApp();
    for (const url of [
      "/api/talk/rooms",
      "/api/talk/rooms/t1/messages",
      "/api/talk/file?path=Talk/a.png",
    ]) {
      expect((await app.inject({ method: "GET", url, headers: auth })).statusCode).toBe(424);
    }
  });

  it("lists rooms trimmed", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url === "https://cloud.test/ocs/v2.php/apps/spreed/api/v4/room") {
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200 },
            data: [
              {
                token: "t1",
                type: 1,
                name: "sam",
                displayName: "Sam",
                unreadMessages: 3,
                lastActivity: 1700000000,
                lastMessage: { message: "hi" },
              },
            ],
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/talk/rooms", headers: auth });
    expect(res.json().rooms).toEqual([
      {
        token: "t1",
        name: "sam",
        displayName: "Sam",
        type: 1,
        unread: 3,
        lastActivity: 1700000000,
        lastMessage: "hi",
      },
    ]);
  });

  it("MODULE_TALK_ROOMS scopes the room list and stubs unjoined rooms (D67)", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url === "https://cloud.test/ocs/v2.php/apps/spreed/api/v4/room") {
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200 },
            data: [
              { token: "t1", name: "sam", displayName: "Sam", unreadMessages: 1, lastActivity: 1 },
              { token: "t2", name: "other", displayName: "Other", unreadMessages: 5 },
            ],
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({
      fetchImpl,
      config: loadConfig({ ...testEnv(), MODULE_TALK_ROOMS: "t1,t3" }),
    });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/talk/rooms", headers: auth });
    expect(res.json().rooms).toEqual([
      {
        token: "t1",
        name: "sam",
        displayName: "Sam",
        type: 0,
        unread: 1,
        lastActivity: 1,
        lastMessage: null,
      },
      {
        token: "t3",
        name: "",
        displayName: "",
        type: 0,
        unread: 0,
        lastActivity: 0,
        lastMessage: null,
        member: false,
      },
    ]);
  });

  it("MODULE_TALK_ROOMS filters the einhub unread poll (D67)", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url === "https://cloud.test/ocs/v2.php/apps/spreed/api/v4/room") {
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200 },
            data: [
              { token: "t1", displayName: "Sam", unreadMessages: 2, lastActivity: 1700000000 },
              { token: "t2", displayName: "Scoped", unreadMessages: 3, lastActivity: 1700000000 },
            ],
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({
      fetchImpl,
      config: loadConfig({
        ...testEnv(),
        MODULE_TALK_ROOMS: "t2",
        MODULE_EINHUB_REFRESH_SECONDS: "0",
      }),
    });
    connect(store, secrets);
    await app.inject({ method: "GET", url: "/api/einhub/notifications", headers: auth });
    const res = await app.inject({
      method: "GET",
      url: "/api/einhub/notifications",
      headers: auth,
    });
    const items = res.json().notifications;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((n: { title: string }) => n.title === "Scoped")).toBe(true);
  });

  it("fetches history without moving the read marker", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.startsWith("https://cloud.test/ocs/v2.php/apps/spreed/api/v1/chat/t1")) {
        expect(url).toContain("lookIntoFuture=0");
        expect(url).toContain("setReadMarker=0");
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200 },
            data: [
              { id: 5, actorId: "sam", actorDisplayName: "Sam", timestamp: 100, message: "hi" },
            ],
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({
      method: "GET",
      url: "/api/talk/rooms/t1/messages?lastKnown=4",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().messages[0].message).toBe("hi");
  });

  it("sends a text message with a generated referenceId", async () => {
    const posted: { url: string; body: string }[] = [];
    const fetchImpl = fakeFetch((url, init) => {
      if (
        url === "https://cloud.test/ocs/v2.php/apps/spreed/api/v1/chat/t1" &&
        init?.method === "POST"
      ) {
        posted.push({ url, body: String(init.body) });
        return json({ ocs: { meta: { status: "ok", statuscode: 201 }, data: { id: 9 } } }, 201);
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({
      method: "POST",
      url: "/api/talk/rooms/t1/messages",
      headers: auth,
      payload: { text: "hello" },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(posted[0]?.body ?? "{}") as { message: string; referenceId: string };
    expect(body.message).toBe("hello");
    expect(body.referenceId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("uploads an image to Talk/ then shares it into the room", async () => {
    const seen: { method?: string; url: string }[] = [];
    const fetchImpl = fakeFetch((url, init) => {
      seen.push({ method: init?.method, url });
      if (init?.method === "MKCOL") return new Response(null, { status: 405 });
      if (init?.method === "PUT" && url.includes("/Talk/")) {
        return new Response(null, { status: 201 });
      }
      if (url === "https://cloud.test/ocs/v2.php/apps/files_sharing/api/v1/shares") {
        const b = JSON.parse(String(init?.body)) as {
          shareType: number;
          shareWith: string;
          path: string;
        };
        expect(b.shareType).toBe(10);
        expect(b.shareWith).toBe("t1");
        expect(b.path).toMatch(/^\/Talk\/\d+-pic\.png$/);
        return json({ ocs: { meta: { status: "ok", statuscode: 200 }, data: { id: 77 } } });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({
      method: "POST",
      url: "/api/talk/rooms/t1/image?name=pic.png",
      headers: { ...auth, "content-type": "application/octet-stream" },
      payload: PNG,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().path).toMatch(/^Talk\/\d+-pic\.png$/);
    const order = seen.map(
      (s) => `${s.method}:${new URL(s.url).pathname.split("/dav/")[1] ?? s.url}`,
    );
    expect(order[0]).toContain("MKCOL");
    expect(order[1]).toContain("PUT");
    expect(order[2]).toContain("shares");
  });

  it("proxies shared files and rejects path traversal", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("/dav/files/frodo/Talk/pic.png")) {
        return new Response(PNG, { status: 200 });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const ok = await app.inject({
      method: "GET",
      url: "/api/talk/file?path=Talk/pic.png",
      headers: auth,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toContain("image/png");
    expect(ok.body).toBe(PNG.toString());
    const bad = await app.inject({
      method: "GET",
      url: "/api/talk/file?path=../etc/passwd",
      headers: auth,
    });
    expect(bad.statusCode).toBe(400);
  });

  it("feeds unread rooms to einhub", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url === "https://cloud.test/ocs/v2.php/apps/spreed/api/v4/room") {
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200 },
            data: [
              { token: "t1", displayName: "Sam", unreadMessages: 2, lastActivity: 1700000000 },
              { token: "t2", displayName: "Quiet", unreadMessages: 0 },
            ],
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store, secrets } = await testApp({
      fetchImpl,
      config: loadConfig({ ...testEnv(), MODULE_EINHUB_REFRESH_SECONDS: "0" }),
    });
    connect(store, secrets);
    const first = await app.inject({
      method: "GET",
      url: "/api/einhub/notifications",
      headers: auth,
    });
    expect(first.json().unread).toBe(1); // first-contact seeding leaves the newest item unread
    const second = await app.inject({
      method: "GET",
      url: "/api/einhub/notifications",
      headers: auth,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().notifications.every((n: { module: string }) => n.module === "talk")).toBe(
      true,
    );
  });
});

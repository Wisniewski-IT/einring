import { describe, expect, it } from "vitest";
import { connect, fakeFetch, json, testApp } from "./test-utils.js";

describe("monitor", () => {
  const ocs = (data: unknown) => json({ ocs: { meta: { status: "ok", statuscode: 200 }, data } });

  it("answers 424 when Nextcloud is not connected", async () => {
    const { app, auth } = await testApp();
    expect(
      (await app.inject({ method: "GET", url: "/api/monitor/server", headers: auth })).statusCode,
    ).toBe(424);
    expect(
      (await app.inject({ method: "GET", url: "/api/monitor/talk-status", headers: auth }))
        .statusCode,
    ).toBe(424);
  });

  it("returns trimmed server health", async () => {
    const fetchImpl = fakeFetch((url) =>
      url.includes("/apps/serverinfo/api/v1/info")
        ? ocs({
            nextcloud: { system: { version: "31.0.0" }, storage: { num_users: 42 } },
            server: {
              webserver: "nginx",
              php: { version: "8.3.1" },
              database: { type: "mysql", version: "10.11", size: 1234 },
            },
            system: {
              cpuload: [0.1, 0.2, 0.3],
              mem_total: 1000,
              mem_free: 400,
              freespace: 99999,
              apps: { num_installed: 30, num_updates_available: 2 },
            },
            activeUsers: { last5minutes: 3, last1hour: 10, last24hours: 20 },
          })
        : json({ error: `unexpected ${url}` }, 500),
    );
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/server", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      available: true,
      health: {
        version: "31.0.0",
        webserver: "nginx",
        phpVersion: "8.3.1",
        database: { type: "mysql", version: "10.11", sizeBytes: 1234 },
        cpuLoad: [0.1, 0.2, 0.3],
        memory: { totalBytes: 1000, freeBytes: 400 },
        swap: null,
        freeSpaceBytes: 99999,
        users: { total: 42, last5min: 3, last1h: 10, last24h: 20 },
        apps: { installed: 30, updatesAvailable: 2 },
      },
      basics: null,
    });
  });

  it("reports available=false when serverinfo denies non-admin accounts", async () => {
    const fetchImpl = fakeFetch((url) =>
      url.includes("/apps/serverinfo/api/v1/info") ? json({}, 401) : json({}, 500),
    );
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/server", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ available: false, health: null, basics: null });
  });

  it("serves basics (capabilities + own quota) to non-admin accounts", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("/apps/serverinfo/api/v1/info")) return json({}, 401);
      if (url.includes("/cloud/capabilities")) {
        return ocs({
          version: { string: "31.0.0" },
          capabilities: {
            theming: { name: "WIT Cloud", productname: "Nextcloud" },
            spreed: { version: "21.1.0" },
            user_status: { enabled: true },
            collectives: {},
          },
        });
      }
      if (url.endsWith("/cloud/user")) {
        return ocs({ quota: { used: 500, free: 500, total: 1000, relative: 50 } });
      }
      return json({ error: `unexpected ${url}` }, 500);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/server", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      available: false,
      health: null,
      basics: {
        product: "WIT Cloud",
        version: "31.0.0",
        quota: { usedBytes: 500, freeBytes: 500, totalBytes: 1000 },
        apps: { talk: "21.1.0", userStatus: true, collectives: true, tables: false },
      },
    });
  });

  it("merges Talk status with provisioning details and groups", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("/apps/user_status/api/v1/statuses")) {
        return ocs([
          { userId: "frodo", status: "online", message: "on vacation", icon: "🌴" },
          { userId: "sam", status: "dnd" },
        ]);
      }
      if (url.includes("/cloud/users/details")) {
        return ocs({
          users: {
            frodo: {
              displayname: "Frodo B.",
              groups: ["shire", "admin"],
              lastLogin: 1700000000000,
            },
            sam: { displayname: "Sam", groups: ["shire"] },
            gollum: { displayname: "Gollum", groups: ["elsewhere"], lastLogin: 0 },
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 500);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/talk-status", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      groupsScope: "all",
      groups: ["admin", "elsewhere", "shire"],
      users: [
        {
          userId: "frodo",
          displayName: "Frodo B.",
          status: "online",
          message: "on vacation",
          icon: "🌴",
          groups: ["shire", "admin"],
          lastSeenAt: 1700000000000,
        },
        {
          userId: "gollum",
          displayName: "Gollum",
          status: "offline",
          message: null,
          icon: null,
          groups: ["elsewhere"],
          lastSeenAt: 0,
        },
        {
          userId: "sam",
          displayName: "Sam",
          status: "dnd",
          message: null,
          icon: null,
          groups: ["shire"],
          lastSeenAt: null,
        },
      ],
    });
  });

  it("degrades to groupsScope=none without admin rights, resolving names via autocomplete", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("/apps/user_status/api/v1/statuses")) {
        return ocs([{ userId: "frodo", status: "online" }]);
      }
      if (url.includes("/apps/spreed/api/v4/core/autocomplete")) {
        return ocs([{ id: "frodo", label: "Frodo B.", source: "users" }]);
      }
      return json({}, 403);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/talk-status", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      groupsScope: "none",
      groups: [],
      users: [
        {
          userId: "frodo",
          displayName: "Frodo B.",
          status: "online",
          message: null,
          icon: null,
          groups: [],
          lastSeenAt: null,
        },
      ],
    });
  });

  it("resolves obfuscated user ids via DAV principals when autocomplete misses", async () => {
    const hash = "03d1595bc373e71671bc5d387c33c2414b9733bcb24aaa2de5cc8e23e258d4a3";
    const fetchImpl = fakeFetch((url, init) => {
      if (url.includes("/apps/user_status/api/v1/statuses")) {
        return ocs([{ userId: hash, status: "offline" }]);
      }
      if (init?.method === "PROPFIND" && url.includes("/principals/users/")) {
        return new Response(
          `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/principals/users/${hash}/</d:href>
    <d:propstat>
      <d:prop><d:displayname>Frodo B.</d:displayname></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
          { status: 207 },
        );
      }
      if (url.includes("/apps/spreed/api/v4/core/autocomplete")) {
        return ocs([]);
      }
      return json({}, 403);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/talk-status", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      groupsScope: "none",
      groups: [],
      users: [
        {
          userId: hash,
          displayName: "Frodo B.",
          status: "offline",
          message: null,
          icon: null,
          groups: [],
          lastSeenAt: null,
        },
      ],
    });
  });

  it("uses managed groups for group-admin accounts (groupsScope=partial)", async () => {
    const fetchImpl = fakeFetch((url, init) => {
      if (url.includes("/apps/user_status/api/v1/statuses")) {
        return ocs([
          { userId: "frodo", status: "online" },
          { userId: "sam", status: "away" },
        ]);
      }
      if (url.includes("/cloud/users/details")) return json({}, 403);
      if (url.endsWith("/cloud/groups")) return ocs({ groups: ["shire"] });
      if (url.includes("/cloud/groups/shire/users")) {
        return ocs({ users: ["frodo", "sam"] });
      }
      if (init?.method === "PROPFIND" && url.includes("/principals/groups/shire")) {
        return new Response(
          `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/principals/groups/shire/</d:href>
    <d:propstat>
      <d:prop><d:displayname>The Shire</d:displayname></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
          { status: 207 },
        );
      }
      if (url.includes("/apps/spreed/api/v4/core/autocomplete")) {
        const q = new URL(url).searchParams.get("search");
        return ocs([{ id: q, label: `${q}-name`, source: "users" }]);
      }
      return json({ error: `unexpected ${url}` }, 500);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/monitor/talk-status", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      groupsScope: "partial",
      groups: ["The Shire"],
      users: [
        {
          userId: "frodo",
          displayName: "frodo-name",
          status: "online",
          message: null,
          icon: null,
          groups: ["The Shire"],
          lastSeenAt: null,
        },
        {
          userId: "sam",
          displayName: "sam-name",
          status: "away",
          message: null,
          icon: null,
          groups: ["The Shire"],
          lastSeenAt: null,
        },
      ],
    });
  });
});

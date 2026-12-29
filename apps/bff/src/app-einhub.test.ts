import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import type { SecretBox } from "./crypto.js";
import type { Store } from "./db.js";
import type { ImapOpen } from "./modules/email.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("einhub", () => {
  const GOTIFY_URL = "https://gotify.test";
  const hubEnv = () => ({ ...testEnv(), MODULE_EINHUB_REFRESH_SECONDS: "0" });

  function seedGotify(store: Store, secrets: SecretBox) {
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "gotify",
      url: GOTIFY_URL,
      secretSealed: secrets.seal(JSON.stringify({ token: "tok", clientId: 1 })),
    });
  }

  function seedEmail(store: Store, secrets: SecretBox) {
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "email",
      url: "imaps://imap.test:993",
      secretSealed: secrets.seal(JSON.stringify({ username: "u", password: "p" })),
    });
  }

  const gotifyFetch = (messages: unknown[]) =>
    fakeFetch(async (url) => {
      if (url.startsWith(`${GOTIFY_URL}/message?`)) return json({ paging: {}, messages });
      return json({ error: `unexpected ${url}` }, 404);
    });

  const MSG_1 = {
    id: 11,
    appid: 2,
    title: "Backup done",
    message: "all good",
    date: "2026-10-17T10:00:00Z",
    priority: 5,
  };

  const get = (app: FastifyInstance, auth: Record<string, string>) =>
    app.inject({ method: "GET", url: "/api/einhub/notifications", headers: auth });

  it("answers an empty feed with no sources connected", async () => {
    const { app, auth } = await testApp();
    const res = await get(app, auth);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ notifications: [], unread: 0 });
  });

  it("seeds first-poll history read except the newest item, which stays unread", async () => {
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(hubEnv()),
      fetchImpl: gotifyFetch([MSG_1]),
    });
    seedGotify(store, secrets);
    const first = await get(app, auth);
    expect(first.json()).toEqual({
      notifications: [
        {
          id: 1,
          module: "gotify",
          title: "Backup done",
          body: "all good",
          at: MSG_1.date,
          read: false,
        },
      ],
      unread: 1,
    });
  });

  it("seeds only the newest of several first-poll items unread", async () => {
    const older = { ...MSG_1, id: 10, title: "Old push", date: "2026-10-16T10:00:00Z" };
    const newer = { ...MSG_1, id: 11, title: "New push", date: "2026-10-17T10:00:00Z" };
    const tied = { ...MSG_1, id: 12, title: "Tied push", date: "2026-10-17T10:00:00Z" };
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(hubEnv()),
      fetchImpl: gotifyFetch([older, newer, tied]),
    });
    seedGotify(store, secrets);
    const res = await get(app, auth);
    const byTitle = (title: string) =>
      res.json().notifications.find((n: { title: string }) => n.title === title);
    expect(byTitle("Old push").read).toBe(true);
    expect(byTitle("New push").read).toBe(false);
    expect(byTitle("Tied push").read).toBe(true);
    expect(res.json().unread).toBe(1);
  });

  it("inserts new upstream items as unread and dedupes by source id", async () => {
    const messages = [MSG_1];
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(hubEnv()),
      fetchImpl: gotifyFetch(messages),
    });
    seedGotify(store, secrets);
    await get(app, auth); // seed
    messages.push({ ...MSG_1, id: 12, title: "New push" });
    const second = await get(app, auth);
    expect(second.json().unread).toBe(2);
    expect(second.json().notifications[0]).toMatchObject({
      module: "gotify",
      title: "New push",
      read: false,
    });
    // Same upstream state again → no duplicates.
    const third = await get(app, auth);
    expect(third.json().notifications).toHaveLength(2);
    expect(third.json().unread).toBe(2);
  });

  it("collects email envelopes via the imap source", async () => {
    const imapOpen: ImapOpen = async () => ({
      mailbox: { exists: 1 },
      connect: async () => {},
      logout: async () => {},
      getMailboxLock: async () => ({ release: () => {} }),
      fetch: async function* () {
        yield {
          uid: 42,
          envelope: {
            subject: "Invoice",
            from: [{ name: "Shop" }],
            date: "2026-10-17T09:00:00Z",
          },
        };
      },
      fetchOne: async () => false,
      list: async function* () {},
      mailboxCreate: async () => ({}),
      messageMove: async () => ({}),
    });
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(hubEnv()),
      imapOpen,
    });
    seedEmail(store, secrets);
    const res = await get(app, auth);
    expect(res.json().notifications[0]).toMatchObject({
      module: "email",
      title: "Invoice",
      body: "Shop",
    });
  });

  it("survives a broken source", async () => {
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(hubEnv()),
      fetchImpl: fakeFetch(() => json({ error: "down" }, 500)),
    });
    seedGotify(store, secrets);
    const res = await get(app, auth);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ notifications: [], unread: 0 });
  });

  it("marks one read and all read; foreign ids answer 404", async () => {
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(hubEnv()),
      fetchImpl: gotifyFetch([
        { ...MSG_1, id: 21 },
        { ...MSG_1, id: 22 },
      ]),
    });
    seedGotify(store, secrets);
    await get(app, auth); // first poll seeds the newest item unread
    store.insertNotification({
      sub: TEST_USER.sub,
      module: "gotify",
      sourceId: "23",
      title: "fresh",
      body: null,
      at: "2026-10-17T11:00:00Z",
    });
    const list = await get(app, auth);
    expect(list.json().unread).toBe(2);
    const id = list.json().notifications[0].id as number;
    const read = await app.inject({
      method: "POST",
      url: `/api/einhub/notifications/${id}/read`,
      headers: auth,
    });
    expect(read.json()).toEqual({ read: true });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/einhub/notifications/999/read",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
    // A foreign user's notification id is unreachable.
    const foreign = store.insertNotification({
      sub: "other",
      module: "gotify",
      sourceId: "9",
      title: "x",
      body: null,
      at: "2026-10-17T11:00:00Z",
    });
    expect(foreign).toBe(true);
    const foreignId = store.listNotifications("other", 1)[0]?.id;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/einhub/notifications/${foreignId}/read`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
    const all = await app.inject({
      method: "POST",
      url: "/api/einhub/read-all",
      headers: auth,
    });
    expect(all.json()).toEqual({ unread: 0 });
    expect(store.unreadNotificationCount(TEST_USER.sub)).toBe(0);
  });

  it("throttles upstream refreshes per user", async () => {
    let upstreamCalls = 0;
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(testEnv()), // default 60s throttle
      fetchImpl: fakeFetch(async (url) => {
        upstreamCalls += 1;
        if (url.startsWith(`${GOTIFY_URL}/message?`))
          return json({ paging: {}, messages: [MSG_1] });
        return json({}, 404);
      }),
    });
    seedGotify(store, secrets);
    await get(app, auth);
    await get(app, auth); // within the throttle window → no second poll
    expect(upstreamCalls).toBe(1);
  });
});

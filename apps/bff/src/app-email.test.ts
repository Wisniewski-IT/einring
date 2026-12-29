import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("email", () => {
  const RFC822 = [
    "From: Galadriel <galadriel@lorien.test>",
    "To: frodo@shire.test",
    "Subject: Ring status",
    "Date: Tue, 16 Oct 2026 10:00:00 +0000",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "It is still on your finger.",
  ].join("\r\n");

  /** Fake IMAP client: `exists` envelopes + one readable source (uid 42). */
  function fakeImap(opts: { exists?: number; authFail?: boolean } = {}) {
    const envelopes = Array.from({ length: opts.exists ?? 7 }, (_, i) => ({
      uid: 36 + i,
      envelope: {
        subject: `Mail ${i + 1}`,
        date: new Date(`2026-10-${10 + i}T08:00:00Z`),
        from: [{ name: `Sender ${i + 1}`, address: `s${i + 1}@test` }],
      },
    }));
    const calls: { host?: string; port?: number; user?: string } = {};
    const moved: [number, string][] = [];
    const open = async (c: { host: string; port: number; user: string }) => {
      Object.assign(calls, c);
      if (opts.authFail) {
        const err = new Error("AUTHENTICATIONFAILED") as Error & { authenticationFailed: boolean };
        err.authenticationFailed = true;
        throw err;
      }
      return {
        mailbox: { exists: envelopes.length },
        connect: async () => {},
        logout: async () => {},
        getMailboxLock: async () => ({ release: () => {} }),
        async *fetch(range: string) {
          // honor "<start>:*" seq ranges (1-based), like a real server
          const start = Number(range.split(":")[0]) || 1;
          for (const m of envelopes.slice(start - 1)) yield m;
        },
        fetchOne: async (_seq: unknown, query?: { source?: boolean }) => {
          const uid = Number(_seq);
          if (uid === 42) {
            return { uid, source: query?.source ? Buffer.from(RFC822) : undefined };
          }
          return false;
        },
        async *list() {
          yield { path: "INBOX" };
          yield { path: "Trash", specialUse: "\\Trash" };
        },
        mailboxCreate: async () => ({}),
        messageMove: async (range: number | string, dest: string) => {
          moved.push([Number(range), dest]);
          return {};
        },
      };
    };
    return { open, calls, moved };
  }

  const JMAP_MAIL_CAP = "urn:ietf:params:jmap:mail";

  /** Fake JMAP server over fetchImpl: session + Mailbox/get + batched Email/* calls. */
  function fakeJmap(opts: { authFail?: boolean; noMail?: boolean } = {}) {
    const emails = Array.from({ length: 7 }, (_, i) => ({
      id: `m${i + 1}`,
      subject: `Mail ${i + 1}`,
      from: [{ name: `Sender ${i + 1}`, email: `s${i + 1}@test` }],
      receivedAt: `2026-10-${10 + i}T08:00:00Z`,
    }));
    const seen: {
      auth?: string | null;
      calls: { name: string; args: Record<string, unknown> }[];
    } = { calls: [] };
    const session = {
      apiUrl: "https://mail.test/jmap/",
      capabilities: opts.noMail
        ? { "urn:ietf:params:jmap:core": {} }
        : { "urn:ietf:params:jmap:core": {}, [JMAP_MAIL_CAP]: {} },
      accounts: { u1: {} },
      primaryAccounts: { [JMAP_MAIL_CAP]: "u1" },
    };
    const fetchImpl = fakeFetch(async (url, init) => {
      if (opts.authFail) return new Response("unauthorized", { status: 401 });
      if (url.endsWith("/.well-known/jmap")) {
        seen.auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
        return json(session);
      }
      if (url === session.apiUrl && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          methodCalls: [string, Record<string, unknown>, string][];
        };
        const methodResponses = body.methodCalls.map(([name, args, callId]) => {
          seen.calls.push({ name, args });
          if (name === "Mailbox/get") {
            return [
              "Mailbox/get",
              {
                accountId: "u1",
                list: [
                  { id: "mb-in", role: "inbox" },
                  { id: "mb-tr", role: "trash" },
                ],
                notFound: [],
              },
              callId,
            ];
          }
          if (name === "Email/query") {
            return [
              "Email/query",
              {
                accountId: "u1",
                ids: emails
                  .slice(-5)
                  .reverse()
                  .map((e) => e.id),
                position: 0,
              },
              callId,
            ];
          }
          if (name === "Email/get") {
            const wanted =
              (args.ids as string[] | undefined) ??
              emails
                .slice(-5)
                .reverse()
                .map((e) => e.id);
            const found = wanted.flatMap((w) => emails.filter((e) => e.id === w));
            const list = args.ids
              ? found.map((e) => ({
                  ...e,
                  textBody: [{ partId: "t" }],
                  htmlBody: [{ partId: "h" }],
                  bodyValues: {
                    t: { value: `Body of ${e.id}` },
                    h: { value: `<p>Body of ${e.id}</p>` },
                  },
                }))
              : found;
            return [
              "Email/get",
              {
                accountId: "u1",
                list,
                notFound: wanted.filter((w) => !found.some((f) => f.id === w)),
              },
              callId,
            ];
          }
          if (name === "Email/set") {
            const updated: Record<string, null> = {};
            const notUpdated: Record<string, { type: string }> = {};
            for (const id of Object.keys((args.update ?? {}) as Record<string, unknown>)) {
              if (emails.some((e) => e.id === id)) updated[id] = null;
              else notUpdated[id] = { type: "notFound" };
            }
            return ["Email/set", { accountId: "u1", updated, notUpdated }, callId];
          }
          return ["error", { type: "unknownMethod" }, callId];
        });
        return json({ methodResponses });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    return { fetchImpl, seen, emails };
  }

  it("connects with a bare host, verifies via IMAP login, lists last 5", async () => {
    const imap = fakeImap();
    const { app, auth, store } = await testApp({
      imapOpen: imap.open,
      // Bare host → JMAP probe runs first; 404 → falls back to IMAP (D61).
      fetchImpl: () => Promise.resolve(new Response("nf", { status: 404 })),
    });
    const conn = await app.inject({
      method: "POST",
      url: "/api/email/credentials",
      headers: auth,
      payload: { username: "frodo", password: "ring", url: "imap.test" },
    });
    expect(conn.statusCode).toBe(200);
    expect(conn.json()).toEqual({ connected: true, url: "imaps://imap.test" });
    expect(imap.calls).toMatchObject({ host: "imap.test", port: 993, user: "frodo" });
    expect(store.getServiceCredential(TEST_USER.sub, "email")?.secretSealed).not.toContain("ring");

    const list = await app.inject({ method: "GET", url: "/api/email/list", headers: auth });
    expect(list.statusCode).toBe(200);
    const emails = list.json().emails as { id: string; account?: string; subject: string }[];
    expect(emails).toHaveLength(5); // 7 exist → newest 5
    // Composite id `accountId|messageId` — the bare `email` credential is account "default" (D60).
    expect(emails[0]?.id).toBe("default|42"); // reversed: newest first
    expect(emails[0]?.account).toBe("default");
    expect(emails[0]?.subject).toBe("Mail 7");
  });

  it("reads a message body by uid, 404s unknown, 424s unconnected", async () => {
    const imap = fakeImap();
    const { app, auth } = await testApp({ imapOpen: imap.open });
    await app.inject({
      method: "POST",
      url: "/api/email/credentials",
      headers: auth,
      payload: { username: "frodo", password: "ring", url: "imaps://imap.test:9993" },
    });
    expect(imap.calls.port).toBe(9993);

    const msg = await app.inject({
      method: "GET",
      url: "/api/email/message/default%7C42",
      headers: auth,
    });
    expect(msg.statusCode).toBe(200);
    expect(msg.json()).toMatchObject({
      subject: "Ring status",
      from: { address: "galadriel@lorien.test" },
      text: expect.stringContaining("still on your finger"),
    });

    expect(
      (await app.inject({ method: "GET", url: "/api/email/message/default%7C99", headers: auth }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: "/api/email/message/x", headers: auth })).statusCode,
    ).toBe(400);

    const del = await app.inject({
      method: "DELETE",
      url: "/api/email/message/default%7C42",
      headers: auth,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ deleted: true });
    expect(imap.moved).toEqual([[42, "Trash"]]);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/email/message/default%7C99",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);

    const { app: bare, auth: bareAuth } = await testApp({ imapOpen: imap.open });
    expect(
      (await bare.inject({ method: "GET", url: "/api/email/list", headers: bareAuth })).statusCode,
    ).toBe(424);
  });

  it("maps an IMAP auth failure to 401 and never stores the secret", async () => {
    const imap = fakeImap({ authFail: true });
    const { app, auth, store } = await testApp({
      imapOpen: imap.open,
      fetchImpl: () => Promise.resolve(new Response("nf", { status: 404 })),
    });
    const conn = await app.inject({
      method: "POST",
      url: "/api/email/credentials",
      headers: auth,
      payload: { username: "frodo", password: "your-password", url: "imap.test" },
    });
    expect(conn.statusCode).toBe(401);
    expect(store.getServiceCredential(TEST_USER.sub, "email")).toBeUndefined();
  });

  it("connects a jmap:// url, verifies via session + mail capability, lists last 5", async () => {
    const jmap = fakeJmap();
    const { app, auth, store } = await testApp({ fetchImpl: jmap.fetchImpl });
    const conn = await app.inject({
      method: "POST",
      url: "/api/email/credentials",
      headers: auth,
      payload: { username: "frodo", password: "ring", url: "jmap://mail.test" },
    });
    expect(conn.statusCode).toBe(200);
    expect(conn.json()).toEqual({ connected: true, url: "https://mail.test" });
    expect(jmap.seen.auth).toBe(`Basic ${Buffer.from("frodo:ring").toString("base64")}`);
    expect(store.getServiceCredential(TEST_USER.sub, "email")?.secretSealed).not.toContain("ring");

    const list = await app.inject({ method: "GET", url: "/api/email/list", headers: auth });
    expect(list.statusCode).toBe(200);
    const emails = list.json().emails as {
      id: string;
      subject: string;
      from: { name: string; address: string } | null;
    }[];
    expect(emails).toHaveLength(5);
    expect(emails[0]?.id).toBe("default|m7");
    expect(emails[0]?.subject).toBe("Mail 7");
    expect(emails[0]?.from).toEqual({ name: "Sender 7", address: "s7@test" });
    // Mailbox lookup, then one batched query+get against the session apiUrl.
    expect(jmap.seen.calls.map((c) => c.name)).toEqual(["Mailbox/get", "Email/query", "Email/get"]);
    const q = jmap.seen.calls.find((c) => c.name === "Email/query");
    expect(q?.args.filter).toEqual({ inMailbox: "mb-in" });
  });

  it("reads a jmap message by id and moves it to Trash on delete", async () => {
    const jmap = fakeJmap();
    const { app, auth, store, secrets } = await testApp({ fetchImpl: jmap.fetchImpl });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "email",
      url: "https://mail.test",
      secretSealed: secrets.seal(JSON.stringify({ username: "u", password: "p" })),
    });

    const msg = await app.inject({
      method: "GET",
      url: "/api/email/message/default%7Cm3",
      headers: auth,
    });
    expect(msg.statusCode).toBe(200);
    expect(msg.json()).toMatchObject({
      subject: "Mail 3",
      from: { address: "s3@test" },
      text: "Body of m3",
      html: "<p>Body of m3</p>",
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/email/message/default%7Cunknown",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);

    const del = await app.inject({
      method: "DELETE",
      url: "/api/email/message/default%7Cm3",
      headers: auth,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ deleted: true });
    const set = jmap.seen.calls.find((c) => c.name === "Email/set");
    expect(set?.args.update).toEqual({ m3: { mailboxIds: { "mb-tr": true } } });
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/email/message/default%7Cnone",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("maps a rejected JMAP login to 401 and a missing mail capability to 502", async () => {
    const fail = fakeJmap({ authFail: true });
    const { app, auth, store } = await testApp({ fetchImpl: fail.fetchImpl });
    const conn = await app.inject({
      method: "POST",
      url: "/api/email/credentials",
      headers: auth,
      payload: { username: "x", password: "y", url: "jmap://mail.test" },
    });
    expect(conn.statusCode).toBe(401);
    expect(store.getServiceCredential(TEST_USER.sub, "email")).toBeUndefined();

    const noMail = fakeJmap({ noMail: true });
    const { app: app2, auth: auth2 } = await testApp({ fetchImpl: noMail.fetchImpl });
    const conn2 = await app2.inject({
      method: "POST",
      url: "/api/email/credentials",
      headers: auth2,
      payload: { username: "x", password: "y", url: "https://mail.test" },
    });
    expect(conn2.statusCode).toBe(502);
  });

  it("feeds jmap messages into einhub with the email id as sourceId", async () => {
    const jmap = fakeJmap();
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig({ ...testEnv(), MODULE_EINHUB_REFRESH_SECONDS: "0" }),
      fetchImpl: jmap.fetchImpl,
    });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "email",
      url: "https://mail.test",
      secretSealed: secrets.seal(JSON.stringify({ username: "u", password: "p" })),
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/einhub/notifications",
      headers: auth,
    });
    const items = (
      res.json().notifications as { module: string; title: string; body: string }[]
    ).filter((n) => n.module === "email");
    expect(items).toHaveLength(5);
    expect(items.find((n) => n.title === "Mail 7")).toMatchObject({ body: "Sender 7" });
  });

  it("adds a second account, merges the inbox, and removes it again (D60)", async () => {
    const imap = fakeImap();
    const jmap = fakeJmap();
    const { app, auth, store, secrets } = await testApp({
      imapOpen: imap.open,
      fetchImpl: jmap.fetchImpl,
    });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "email",
      url: "imaps://imap.test",
      secretSealed: secrets.seal(JSON.stringify({ username: "u", password: "p" })),
    });

    // Add a jmap account — verified via session + capability, stored as email:<slug>.
    const add = await app.inject({
      method: "POST",
      url: "/api/email/accounts",
      headers: auth,
      payload: { username: "frodo", password: "ring", url: "jmap://mail.test" },
    });
    expect(add.statusCode).toBe(200);
    expect(add.json()).toMatchObject({ id: "frodo-mail.test", connected: true });
    expect(
      store.getServiceCredential(TEST_USER.sub, "email:frodo-mail.test")?.secretSealed,
    ).not.toContain("ring");

    const accs = await app.inject({ method: "GET", url: "/api/email/accounts", headers: auth });
    expect(accs.json().accounts).toEqual([
      { id: "default", username: "u", url: "imaps://imap.test" },
      { id: "frodo-mail.test", username: "frodo", url: "https://mail.test" },
    ]);

    // Merged inbox: composite ids, both accounts present.
    const list = await app.inject({ method: "GET", url: "/api/email/list", headers: auth });
    const emails = list.json().emails as { id: string; account: string }[];
    expect(emails).toHaveLength(5);
    expect(emails.some((e) => e.id.startsWith("default|"))).toBe(true);
    expect(emails.some((e) => e.id.startsWith("frodo-mail.test|"))).toBe(true);

    // Read on the second account via its composite id.
    const msg = await app.inject({
      method: "GET",
      url: "/api/email/message/frodo-mail.test%7Cm3",
      headers: auth,
    });
    expect(msg.statusCode).toBe(200);
    expect(msg.json().subject).toBe("Mail 3");

    // Remove; unknown account id then 404s on both levels.
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/email/accounts/frodo-mail.test",
          headers: auth,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/email/accounts/frodo-mail.test",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/email/message/frodo-mail.test%7Cm3",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("auto-probes a bare host: jmap first, then imap (D61)", async () => {
    // JMAP wins when session + mail capability check pass → https:// stored.
    const jmap = fakeJmap();
    const { app, auth, store } = await testApp({ fetchImpl: jmap.fetchImpl });
    const add = await app.inject({
      method: "POST",
      url: "/api/email/accounts",
      headers: auth,
      payload: { username: "u", password: "p", url: "mail.test" },
    });
    expect(add.statusCode).toBe(200);
    expect(add.json().url).toBe("https://mail.test");
    expect(store.getServiceCredential(TEST_USER.sub, "email:u-mail.test")?.url).toBe(
      "https://mail.test",
    );

    // No JMAP endpoint → falls back to IMAP.
    const imap = fakeImap();
    const dead = () => Promise.resolve(new Response("nf", { status: 404 }));
    const {
      app: app2,
      auth: auth2,
      store: store2,
    } = await testApp({
      imapOpen: imap.open,
      fetchImpl: dead,
    });
    const add2 = await app2.inject({
      method: "POST",
      url: "/api/email/accounts",
      headers: auth2,
      payload: { username: "u", password: "p", url: "imap.test" },
    });
    expect(add2.statusCode).toBe(200);
    expect(store2.getServiceCredential(TEST_USER.sub, "email:u-imap.test")?.url).toBe(
      "imaps://imap.test",
    );

    // A JMAP 401 means wrong credentials — the IMAP backend is never tried.
    const rej = fakeJmap({ authFail: true });
    const imap2 = fakeImap();
    const { app: app3, auth: auth3 } = await testApp({
      imapOpen: imap2.open,
      fetchImpl: rej.fetchImpl,
    });
    const add3 = await app3.inject({
      method: "POST",
      url: "/api/email/accounts",
      headers: auth3,
      payload: { username: "u", password: "p", url: "mail.test" },
    });
    expect(add3.statusCode).toBe(401);
    expect(imap2.calls.host).toBeUndefined();
  });

  it("detects the protocol for a bare server without storing (D61)", async () => {
    const jmap = fakeJmap();
    const { app, auth } = await testApp({ fetchImpl: jmap.fetchImpl });
    const p = await app.inject({
      method: "POST",
      url: "/api/email/probe",
      headers: auth,
      payload: { username: "u", password: "p", url: "mail.test" },
    });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toEqual({ protocol: "jmap", url: "https://mail.test" });
    // Detection only — no account stored.
    const accs = await app.inject({ method: "GET", url: "/api/email/accounts", headers: auth });
    expect(accs.json().accounts).toEqual([]);

    // No JMAP endpoint → IMAP detected.
    const imap = fakeImap();
    const dead = () => Promise.resolve(new Response("nf", { status: 404 }));
    const { app: app2, auth: auth2 } = await testApp({
      imapOpen: imap.open,
      fetchImpl: dead,
    });
    const p2 = await app2.inject({
      method: "POST",
      url: "/api/email/probe",
      headers: auth2,
      payload: { username: "u", password: "p", url: "imap.test" },
    });
    expect(p2.statusCode).toBe(200);
    expect(p2.json()).toEqual({ protocol: "imap", url: "imaps://imap.test" });

    // Auth rejected by a live JMAP endpoint still means JMAP — auth surfaces at save.
    const rej = fakeJmap({ authFail: true });
    const { app: app3, auth: auth3 } = await testApp({ fetchImpl: rej.fetchImpl });
    const p3 = await app3.inject({
      method: "POST",
      url: "/api/email/probe",
      headers: auth3,
      payload: { username: "u", password: "your-password", url: "mail.test" },
    });
    expect(p3.statusCode).toBe(200);
    expect(p3.json().protocol).toBe("jmap");

    // Neither reachable → 502.
    const { app: app4, auth: auth4 } = await testApp({
      imapOpen: async () => {
        throw new Error("refused");
      },
      fetchImpl: dead,
    });
    const p4 = await app4.inject({
      method: "POST",
      url: "/api/email/probe",
      headers: auth4,
      payload: { username: "u", password: "p", url: "nowhere.test" },
    });
    expect(p4.statusCode).toBe(502);
  });
});

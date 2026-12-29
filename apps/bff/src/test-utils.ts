import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { type AppDeps, buildApp } from "./app.js";
import type { AuthUser } from "./auth.js";
import { loadConfig } from "./config.js";
import { createSecretBox, type SecretBox } from "./crypto.js";
import { openStore, type Store } from "./db.js";
import type { Fetch } from "./nextcloud/client.js";

export const TEST_USER: AuthUser = { sub: "user-1", name: "Frodo", email: "frodo@shire.test" };
export const TOKEN = "valid-token";

export function testEnv(): Record<string, string> {
  return {
    AUTHENTIK_ISSUER: "https://auth.test/application/o/einring/",
    AUTHENTIK_CLIENT_ID: "einring-client",
    NEXTCLOUD_URL: "https://cloud.test/",
    MODULE_TABLES_APPLICATION_ID: "3",
    MODULE_SCHOOL_DB: ":memory:",
    MODULE_SCHOOL_MEDIA_DIR: mkdtempSync(join(tmpdir(), "school-media-")),
    ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    STATIC_DIR: "./does-not-exist",
  };
}

export function testConfig() {
  return loadConfig(testEnv());
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

export function fakeFetch(handler: FetchHandler): Fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(String(input instanceof Request ? input.url : input), init))) as Fetch;
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function testApp(overrides: Partial<AppDeps> = {}) {
  const config = testConfig();
  const store = openStore(":memory:");
  const secrets = createSecretBox(config.ENCRYPTION_KEY);
  const app = await buildApp({
    config,
    store,
    secrets,
    verifyToken: async (token) => {
      if (token !== TOKEN) throw new Error("bad token");
      return TEST_USER;
    },
    fetchImpl: fakeFetch(() => json({ error: "unexpected fetch" }, 500)),
    logger: false,
    ...overrides,
  });
  return { app, store, config, secrets, auth: { authorization: `Bearer ${TOKEN}` } };
}

/* Shared helpers extracted from app.test.ts. */

export function nextcloudFlowFake(state: { finished: boolean }, capture: { code?: string }) {
  return fakeFetch((url, init) => {
    if (url === "https://cloud.test/index.php/login/v2" && init?.method === "POST") {
      return json({ poll: { token: "poll-token", endpoint: POLL_URL }, login: LOGIN_URL });
    }
    if (url === POLL_URL) {
      return state.finished
        ? json({ server: "https://cloud.test", loginName: "frodo", appPassword: "your-password" })
        : new Response("", { status: 404 });
    }
    if (url === "https://cloud.test/ocs/v2.php/cloud/user") {
      return json({
        ocs: { meta: { status: "ok", statuscode: 200 }, data: { displayname: "Frodo B." } },
      });
    }
    const m = /einring-sign-in-(\d{6})\.txt$/.exec(String(url));
    if (m && init?.method === "PUT") {
      capture.code = m[1];
      return new Response("", { status: 201 });
    }
    if (m && init?.method === "DELETE") return new Response("", { status: 204 });
    if (url === "https://cloud.test/ocs/v2.php/core/apppassword" && init?.method === "DELETE") {
      return json({ ocs: { meta: { status: "ok", statuscode: 100 }, data: {} } });
    }
    return json({ error: `unexpected ${url}` }, 500);
  });
}

export const LOGIN_URL = "https://cloud.test/login/v2/flow/abc";

export const POLL_URL = "https://cloud.test/login/v2/poll";

export async function claimFlow(
  app: FastifyInstance,
  flow: string,
  capture: { code?: string },
  headers?: Record<string, string>,
) {
  const res = await app.inject({
    method: "POST",
    url: "/api/nextcloud/login-flow/claim",
    headers,
    payload: { flow, code: capture.code },
  });
  return res;
}

export const connect = (store: Store, secrets: SecretBox) =>
  store.saveCredential({
    sub: TEST_USER.sub,
    server: "https://cloud.test",
    loginName: "frodo",
    appPasswordSealed: secrets.seal("app-pw"),
  });

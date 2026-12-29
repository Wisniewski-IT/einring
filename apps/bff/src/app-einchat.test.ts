import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("einchat", () => {
  const chatEnv = (extra: Record<string, string> = {}) => ({
    ...testEnv(),
    LLM_URL: "https://llm.test/v1",
    LLM_CHAT_MODEL: "chat-m",
    LLM_EMBED_MODEL: "embed-m",
    ...extra,
  });

  /** Wraps a sequence of chat-completion responses; records each request body. */
  const chatFake = (
    turns: object[],
    calls: { body: { messages?: { role: string }[] } }[] = [],
    extra?: (url: string, init?: RequestInit) => Response | null | Promise<Response | null>,
  ) =>
    fakeFetch(async (url, init) => {
      const viaExtra = await extra?.(url, init);
      if (viaExtra) return viaExtra;
      if (url === "https://llm.test/v1/chat/completions") {
        const body = JSON.parse(String(init?.body)) as { messages?: { role: string }[] };
        calls.push({ body });
        return json(turns[Math.min(calls.length - 1, turns.length - 1)]);
      }
      return json({ error: `unexpected ${url}` }, 500);
    });

  const toolCall = (name: string, args: object, id = "call-1") => ({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  });
  const reply = (content: string) => ({ choices: [{ message: { role: "assistant", content } }] });

  const post = (app: FastifyInstance, auth: Record<string, string>, payload: object) =>
    app.inject({ method: "POST", url: "/api/einchat/message", headers: auth, payload });

  it("reports configured=false and 424s when the LLM is unset", async () => {
    const { app, auth } = await testApp();
    const status = await app.inject({ method: "GET", url: "/api/einchat/status", headers: auth });
    expect(status.json().configured).toBe(false);
    expect(
      (await post(app, auth, { messages: [{ role: "user", content: "hi" }] })).statusCode,
    ).toBe(424);
  });

  it("exposes the configured input placeholder on status", async () => {
    const { app, auth } = await testApp({
      config: loadConfig(chatEnv({ MODULE_EINCHAT_PLACEHOLDER: "Wie viele m² verbaut?" })),
    });
    const status = await app.inject({ method: "GET", url: "/api/einchat/status", headers: auth });
    expect(status.json().placeholder).toBe("Wie viele m² verbaut?");
  });

  it("lists enabled provider tools in status", async () => {
    const { app, auth } = await testApp({ config: loadConfig(chatEnv()) });
    const status = await app.inject({ method: "GET", url: "/api/einchat/status", headers: auth });
    expect(status.json()).toEqual({
      configured: true,
      tools: [
        "einhub_notifications",
        "aufmass_list_nodes",
        "aufmass_get_rows",
        "wiki_search",
        "yamtrack_search_media",
        "yamtrack_list_media",
        "audiobookshelf_search",
        "audiobookshelf_in_progress",
        "navidrome_search",
        "navidrome_albums",
        "einmusic_library",
        "trek_list_trips",
        "trek_trip_details",
        "trek_bucket_list",
        "email_recent",
        "email_read",
        "gotify_recent_messages",
        "gotify_applications",
        "gitlab_todos",
        "gitlab_projects",
        "github_notifications",
        "authentik_status",
        "matrix_rooms",
        "eindav_contacts",
        "recipes_search",
        "school_today",
        "stalwart_info",
        "stalwart_principals",
        "itsaplan_boards",
        "itsaplan_tickets",
        "eintime_entries",
        "eintime_projects",
        "eintime_report",
      ],
    });
  });

  it("returns the reply directly when the model makes no tool calls", async () => {
    const calls: { body: { messages?: { role: string }[] } }[] = [];
    const { app, auth } = await testApp({
      config: loadConfig(chatEnv()),
      fetchImpl: chatFake([reply("Hello there.")], calls),
    });
    const res = await post(app, auth, { messages: [{ role: "user", content: "hi" }] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ reply: "Hello there." });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.messages?.[0]?.role).toBe("system");
  });

  it("rejects malformed histories", async () => {
    const { app, auth } = await testApp({ config: loadConfig(chatEnv()) });
    expect((await post(app, auth, {})).statusCode).toBe(400);
    expect((await post(app, auth, { messages: [] })).statusCode).toBe(400);
    expect(
      (await post(app, auth, { messages: [{ role: "system", content: "x" }] })).statusCode,
    ).toBe(400);
  });

  it("runs the tool loop: call → result message → final answer", async () => {
    const calls: {
      body: { messages?: { role: string; content?: string; tool_call_id?: string }[] };
    }[] = [];
    const yt = (url: string) => {
      if (url === "https://yt.test/api/v1/media/movie/?limit=200&offset=0") {
        return json([{ title: "The Ring", media_id: 1, media_type: "movie", status: 3 }]);
      }
      if (url.startsWith("https://yt.test/")) return json({ error: `unexpected ${url}` }, 404);
      return null; // not ours — fall through to the LLM fake
    };
    const { app, auth, store, secrets } = await testApp({
      config: loadConfig(chatEnv()),
      fetchImpl: chatFake(
        [toolCall("yamtrack_search_media", { query: "ring" }), reply("Yes — watched.")],
        calls,
        yt,
      ),
    });
    // Connect the user's yamtrack account directly in the store.
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "yamtrack",
      url: "https://yt.test",
      secretSealed: secrets.seal("yt-key"),
    });
    const res = await post(app, auth, {
      messages: [{ role: "user", content: "have I watched The Ring?" }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().reply).toBe("Yes — watched.");
    expect(calls).toHaveLength(2);
    const toolMsg = calls[1]?.body.messages?.find((m) => m.role === "tool");
    expect(toolMsg?.tool_call_id).toBe("call-1");
    expect(toolMsg?.content).toContain("The Ring");
    expect(toolMsg?.content).toContain('"watched":true');
    // The stored key never reaches the model.
    expect(toolMsg?.content).not.toContain("yt-key");
  });

  it("tells the model the service is not connected when the user has no credential", async () => {
    const calls: { body: { messages?: { role: string; content?: string }[] } }[] = [];
    const { app, auth } = await testApp({
      config: loadConfig(chatEnv()),
      fetchImpl: chatFake(
        [toolCall("yamtrack_search_media", { query: "ring" }), reply("Connect Yamtrack first.")],
        calls,
      ),
    });
    const res = await post(app, auth, {
      messages: [{ role: "user", content: "have I watched The Ring?" }],
    });
    expect(res.json().reply).toBe("Connect Yamtrack first.");
    const toolMsg = calls[1]?.body.messages?.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("not_connected");
  });

  it("caps the loop at 5 tool rounds, then forces a final answer", async () => {
    const calls: { body: unknown }[] = [];
    const { app, auth } = await testApp({
      config: loadConfig(chatEnv()),
      fetchImpl: chatFake(
        [
          toolCall("nope_tool", {}),
          toolCall("nope_tool", {}),
          toolCall("nope_tool", {}),
          toolCall("nope_tool", {}),
          toolCall("nope_tool", {}),
          reply("summary"),
        ],
        calls as never,
      ),
    });
    const res = await post(app, auth, { messages: [{ role: "user", content: "go" }] });
    expect(res.statusCode).toBe(200);
    expect(res.json().reply).toBe("summary");
    expect(calls).toHaveLength(6); // 5 tool rounds + 1 forced final
  });

  it("lists tools per module with enabled flags; PUT persists the selection", async () => {
    const { app, auth, store } = await testApp({ config: loadConfig(chatEnv()) });
    const all = await app.inject({ method: "GET", url: "/api/einchat/tools", headers: auth });
    expect(
      all
        .json()
        .tools.filter((t: { module: string }) => t.module === "wiki" || t.module === "yamtrack"),
    ).toEqual([
      { name: "wiki_search", module: "wiki", enabled: true },
      { name: "yamtrack_search_media", module: "yamtrack", enabled: true },
      { name: "yamtrack_list_media", module: "yamtrack", enabled: true },
    ]);
    expect(all.json().tools.length).toBe(33);
    const put = await app.inject({
      method: "PUT",
      url: "/api/einchat/tools",
      headers: auth,
      payload: { disabled: ["yamtrack_search_media", "yamtrack_list_media"] },
    });
    expect(put.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/api/einchat/tools", headers: auth });
    expect(after.json().tools.find((t: { name: string }) => t.name === "wiki_search").enabled).toBe(
      true,
    );
    expect(
      after.json().tools.filter((t: { module: string }) => t.module === "yamtrack"),
    ).toHaveLength(2);
    expect(
      after
        .json()
        .tools.every((t: { enabled: boolean; module: string }) =>
          t.module === "yamtrack" ? !t.enabled : t.enabled,
        ),
    ).toBe(true);
    // Per-user: another sub keeps the default (all enabled).
    expect(store.getModuleSettings("other-user", "einchat")).toBeUndefined();
    // Bad payloads
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/einchat/tools",
          headers: auth,
          payload: { disabled: "x" },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("disabled tools are not offered to the model (and status reflects it)", async () => {
    const calls: { body: { tools?: { function: { name: string } }[] } }[] = [];
    const { app, auth } = await testApp({
      config: loadConfig(chatEnv()),
      fetchImpl: chatFake([reply("ok")], calls as never),
    });
    const all = await app.inject({ method: "GET", url: "/api/einchat/tools", headers: auth });
    await app.inject({
      method: "PUT",
      url: "/api/einchat/tools",
      headers: auth,
      payload: { disabled: all.json().tools.map((t: { name: string }) => t.name) },
    });
    const status = await app.inject({ method: "GET", url: "/api/einchat/status", headers: auth });
    expect(status.json().tools).toEqual([]);
    const res = await post(app, auth, { messages: [{ role: "user", content: "hi" }] });
    expect(res.statusCode).toBe(200);
    // No tools offered — the field is omitted entirely.
    expect(calls[0]?.body.tools).toBeUndefined();
  });
});

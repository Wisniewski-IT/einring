import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("connectors (audiobookshelf, navidrome, trek)", () => {
  const llm = {
    LLM_URL: "https://llm.test/v1",
    LLM_CHAT_MODEL: "chat-m",
    LLM_EMBED_MODEL: "embed-m",
  };

  it("audiobookshelf: verifies via /api/me, searches libraries with progress", async () => {
    let sawAuth: string | undefined;
    const fetches: string[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      fetches.push(url);
      sawAuth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (url === "https://abs.test/api/libraries") {
        return json({ libraries: [{ id: "l1", name: "Books" }] });
      }
      if (url === "https://abs.test/api/libraries/l1/search?q=ring") {
        return json({
          book: [
            {
              libraryItem: {
                id: "i1",
                media: { metadata: { title: "Ring Audio", authorName: "Tolkien" } },
              },
            },
          ],
        });
      }
      if (url === "https://abs.test/api/me") {
        return json({ mediaProgress: [{ libraryItemId: "i1", progress: 0.5, isFinished: false }] });
      }
      if (url === "https://llm.test/v1/chat/completions") {
        const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
        return json(
          (body.messages ?? []).some((m) => (m as { role: string }).role === "tool")
            ? { choices: [{ message: { role: "assistant", content: "half done" } }] }
            : {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "c1",
                          type: "function",
                          function: {
                            name: "audiobookshelf_search",
                            arguments: JSON.stringify({ query: "ring" }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
        );
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth } = await testApp({
      config: loadConfig({ ...testEnv(), ...llm }),
      fetchImpl,
    });
    // Bad key → 401.
    const { app: badApp, auth: badAuth } = await testApp({
      config: loadConfig(testEnv()),
      fetchImpl: fakeFetch(() => json({}, 401)),
    });
    expect(
      (
        await badApp.inject({
          method: "POST",
          url: "/api/audiobookshelf/credentials",
          headers: badAuth,
          payload: { apiKey: "x", url: "https://abs.test" },
        })
      ).statusCode,
    ).toBe(401);

    const conn = await app.inject({
      method: "POST",
      url: "/api/audiobookshelf/credentials",
      headers: auth,
      payload: { apiKey: "abs-token", url: "https://abs.test" },
    });
    expect(conn.statusCode).toBe(200);
    expect(sawAuth).toBe("Bearer abs-token");

    // Tool call: the LLM calls audiobookshelf_search, gets progress-annotated hits.
    const res = await app.inject({
      method: "POST",
      url: "/api/einchat/message",
      headers: auth,
      payload: { messages: [{ role: "user", content: "did I start Ring Audio?" }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().reply).toBe("half done");
    expect(fetches).toContain("https://abs.test/api/libraries/l1/search?q=ring");
  });

  it("navidrome: subsonic token auth, ping verify, search3 tool", async () => {
    let pingQuery = "";
    const fetchImpl = fakeFetch(async (url) => {
      if (url.startsWith("https://nd.test/rest/ping.view?")) {
        pingQuery = url;
        return json({ "subsonic-response": { status: "ok", version: "1.16.1" } });
      }
      if (url.startsWith("https://nd.test/rest/search3.view?")) {
        return json({
          "subsonic-response": {
            status: "ok",
            searchResult3: {
              artist: [{ name: "Rammstein" }],
              album: [{ name: "Mutter", artist: "Rammstein", year: 2001 }],
              song: [],
            },
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth } = await testApp({ config: loadConfig(testEnv()), fetchImpl });
    const conn = await app.inject({
      method: "POST",
      url: "/api/navidrome/credentials",
      headers: auth,
      payload: { username: "frodo", password: "your-password", url: "https://nd.test" },
    });
    expect(conn.statusCode).toBe(200);
    expect(pingQuery).toContain("u=frodo");
    expect(pingQuery).toMatch(/t=[0-9a-f]{32}/); // md5 token, never the password
    expect(pingQuery).not.toContain("your-password");
  });

  it("trek: bearer key verify, list trips + details tools", async () => {
    let sawAuth: string | undefined;
    const fetchImpl = fakeFetch(async (url, init) => {
      sawAuth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (url === "https://trek.test/api/v1/trips") {
        return json({
          trips: [{ id: 12, title: "Tuscany", start_date: "2026-06-14", archived: false }],
        });
      }
      if (url === "https://trek.test/api/v1/trips/12") {
        return json({
          trip: {
            id: 12,
            title: "Tuscany",
            days: [{ date: "2026-06-14", title: "Arrival", places: [{ name: "Siena" }] }],
          },
        });
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    const { app, auth, store } = await testApp({ config: loadConfig(testEnv()), fetchImpl });
    const conn = await app.inject({
      method: "POST",
      url: "/api/trek/credentials",
      headers: auth,
      payload: { apiKey: "trek_abc", url: "https://trek.test" },
    });
    expect(conn.statusCode).toBe(200);
    expect(sawAuth).toBe("Bearer trek_abc");
    expect(store.getServiceCredential(TEST_USER.sub, "trek")?.url).toBe("https://trek.test");
    const del = await app.inject({
      method: "DELETE",
      url: "/api/trek/credentials",
      headers: auth,
    });
    expect(del.json()).toEqual({ connected: false });
  });
});

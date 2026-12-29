import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import type { AppDeps } from "./app.js";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

describe("einmusic", () => {
  const MP3 = Buffer.from("FAKEMP3DATA!!");
  const mkDir = () => mkdtempSync(join(tmpdir(), "einmusic-"));
  const musicApp = (overrides: Partial<AppDeps> = {}) =>
    testApp({ config: loadConfig({ ...testEnv(), DATA_DIR: mkDir() }), ...overrides });

  const upload = (app: FastifyInstance, auth: Record<string, string>, name = "Song One.mp3") =>
    app.inject({
      method: "POST",
      url: `/api/einmusic/tracks?name=${encodeURIComponent(name)}`,
      headers: { ...auth, "content-type": "audio/mpeg" },
      payload: MP3,
    });

  it("uploads, lists, streams (full + range), and deletes a track", async () => {
    const dir = mkDir();
    const { app, auth } = await testApp({ config: loadConfig({ ...testEnv(), DATA_DIR: dir }) });
    const up = await upload(app, auth, "Frodo - Ring Theme.mp3");
    expect(up.statusCode).toBe(201);
    const track = up.json().track;
    expect(track.title).toBe("Ring Theme");
    expect(track.bytes).toBe(MP3.length);
    expect(existsSync(join(dir, "einmusic", `${track.id}.mp3`))).toBe(true);

    const list = await app.inject({ method: "GET", url: "/api/einmusic/tracks", headers: auth });
    expect(list.json().tracks).toHaveLength(1);

    const full = await app.inject({
      method: "GET",
      url: `/api/einmusic/tracks/${track.id}/stream`,
      headers: auth,
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("audio/mpeg");
    expect(full.body).toBe(MP3.toString());

    const part = await app.inject({
      method: "GET",
      url: `/api/einmusic/tracks/${track.id}/stream`,
      headers: { ...auth, range: "bytes=0-3" },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 0-3/${MP3.length}`);
    expect(part.body).toBe("FAKE");

    const bad = await app.inject({
      method: "GET",
      url: `/api/einmusic/tracks/${track.id}/stream`,
      headers: { ...auth, range: "bytes=99-100" },
    });
    expect(bad.statusCode).toBe(416);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/einmusic/tracks/${track.id}`,
      headers: auth,
    });
    expect(del.statusCode).toBe(200);
    expect(existsSync(join(dir, "einmusic", `${track.id}.mp3`))).toBe(false);
    const rel = await app.inject({ method: "GET", url: "/api/einmusic/tracks", headers: auth });
    expect(rel.json().tracks).toHaveLength(0);
  });

  it("scopes tracks and playlists per user; 404s foreign ids", async () => {
    const { app, auth } = await musicApp({
      verifyToken: async (token) => (token === "other" ? { sub: "other" } : TEST_USER),
    });
    await upload(app, auth);
    const foreign = await app.inject({
      method: "GET",
      url: "/api/einmusic/tracks/1/stream",
      headers: { authorization: "Bearer other" },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it("creates playlists, replaces tracks atomically, rejects foreign track ids", async () => {
    const { app, auth } = await musicApp();
    const t1 = (await upload(app, auth, "a.mp3")).json().track.id;
    const t2 = (await upload(app, auth, "b.mp3")).json().track.id;
    const pl = (
      await app.inject({
        method: "POST",
        url: "/api/einmusic/playlists",
        headers: auth,
        payload: { name: "Road" },
      })
    ).json().playlist;
    expect(pl.name).toBe("Road");

    const put = await app.inject({
      method: "PUT",
      url: `/api/einmusic/playlists/${pl.id}`,
      headers: auth,
      payload: { trackIds: [t2, t1] },
    });
    expect(put.statusCode).toBe(200);
    const detail = await app.inject({
      method: "GET",
      url: `/api/einmusic/playlists/${pl.id}`,
      headers: auth,
    });
    expect(detail.json().tracks.map((t: { id: number }) => t.id)).toEqual([t2, t1]);

    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/einmusic/playlists/${pl.id}`,
          headers: auth,
          payload: { trackIds: [999] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/einmusic/playlists/${pl.id}`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/einmusic/playlists/${pl.id}`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("bridges navidrome playlists + streams via the sealed credential; 424 without it", async () => {
    const { app, auth, store, secrets } = await musicApp({
      fetchImpl: fakeFetch(async (url) => {
        if (url.includes("/rest/getPlaylists.view")) {
          return json({
            "subsonic-response": {
              status: "ok",
              playlists: { playlist: [{ id: "p1", name: "Mix", songCount: 2 }] },
            },
          });
        }
        if (url.includes("/rest/getPlaylist.view")) {
          return json({
            "subsonic-response": {
              status: "ok",
              playlist: {
                id: "p1",
                name: "Mix",
                entry: [{ id: "s1", title: "One", artist: "A", album: "B", duration: 61 }],
              },
            },
          });
        }
        if (url.includes("/rest/stream.view")) {
          return new Response(MP3, {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          });
        }
        return json({ error: `unexpected ${url}` }, 404);
      }),
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/einmusic/navidrome/playlists",
          headers: auth,
        })
      ).statusCode,
    ).toBe(424);

    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "navidrome",
      url: "https://music.test",
      secretSealed: secrets.seal(JSON.stringify({ username: "frodo", password: "ring" })),
    });

    const pls = await app.inject({
      method: "GET",
      url: "/api/einmusic/navidrome/playlists",
      headers: auth,
    });
    expect(pls.json().playlists).toEqual([{ id: "p1", name: "Mix", songCount: 2 }]);
    const detail = await app.inject({
      method: "GET",
      url: "/api/einmusic/navidrome/playlists/p1",
      headers: auth,
    });
    expect(detail.json().tracks[0]).toMatchObject({ id: "s1", title: "One", artist: "A" });
    const stream = await app.inject({
      method: "GET",
      url: "/api/einmusic/navidrome/stream?songId=s1",
      headers: auth,
    });
    expect(stream.statusCode).toBe(200);
    expect(stream.body).toBe(MP3.toString());
  });
});

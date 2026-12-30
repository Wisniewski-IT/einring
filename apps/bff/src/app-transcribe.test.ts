import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "./test-utils.js";

const AUTH = { authorization: "Bearer valid-token" };

function sttConfig(env: Record<string, string> = {}) {
  return loadConfig({ ...testEnv(), ...env });
}

function transcriptPayload(over: Record<string, unknown> = {}) {
  return {
    title: "Weekly sync",
    language: "de",
    durationMs: 65_000,
    backend: "local",
    segments: [
      { speaker: "SPEAKER_00", startMs: 0, endMs: 12_000, text: "Guten Morgen allerseits." },
      { speaker: "SPEAKER_01", startMs: 12_500, endMs: 30_000, text: "Morgen, let's start." },
    ],
    ...over,
  };
}

async function createTranscript(app: FastifyInstance, over: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST",
    url: "/api/transcribe/transcripts",
    headers: AUTH,
    payload: transcriptPayload(over),
  });
}

describe("transcribe transcripts", () => {
  it("creates a transcript with segments and lists metadata", async () => {
    const { app, auth } = await testApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/transcribe/transcripts",
      headers: auth,
      payload: transcriptPayload(),
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body.transcript.title).toBe("Weekly sync");
    expect(body.segments).toHaveLength(2);
    expect(body.segments[0]).toMatchObject({ speaker: "SPEAKER_00", startMs: 0, endMs: 12_000 });

    const list = await app.inject({
      method: "GET",
      url: "/api/transcribe/transcripts",
      headers: auth,
    });
    expect(list.statusCode).toBe(200);
    const [row] = list.json().transcripts;
    expect(row).toMatchObject({
      title: "Weekly sync",
      durationMs: 65_000,
      backend: "local",
      segmentCount: 2,
      speakerCount: 2,
    });
  });

  it("defaults the title to a timestamp and accepts an empty segment list", async () => {
    const { app, auth } = await testApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/transcribe/transcripts",
      headers: auth,
      payload: { backend: "cloud", segments: [] },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().transcript.title).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(res.json().segments).toEqual([]);
  });

  it("returns 404 for foreign transcripts on get/patch/delete", async () => {
    const { app, auth, store } = await testApp({
      verifyToken: async (token) =>
        token === "other-token" ? { sub: "user-2", name: "Sam" } : TEST_USER,
    });
    const created = await createTranscript(app);
    const id = created.json().transcript.id;
    const other = { authorization: "Bearer other-token" };

    for (const [method, url, payload] of [
      ["GET", `/api/transcribe/transcripts/${id}`, undefined],
      ["PATCH", `/api/transcribe/transcripts/${id}`, { title: "x" }],
      ["DELETE", `/api/transcribe/transcripts/${id}`, undefined],
    ] as const) {
      const res = await app.inject({ method, url, headers: other, payload });
      expect(res.statusCode).toBe(404);
    }
    // Owner still sees it.
    const own = await app.inject({
      method: "GET",
      url: `/api/transcribe/transcripts/${id}`,
      headers: auth,
    });
    expect(own.statusCode).toBe(200);
    expect(store.getTranscribeTranscript("user-2", id)).toBeUndefined();
  });

  it("patches the title and deletes the transcript with its segments", async () => {
    const { app, auth } = await testApp();
    const created = await createTranscript(app);
    const id = created.json().transcript.id;

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/transcribe/transcripts/${id}`,
      headers: auth,
      payload: { title: "Renamed" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().transcript.title).toBe("Renamed");

    const del = await app.inject({
      method: "DELETE",
      url: `/api/transcribe/transcripts/${id}`,
      headers: auth,
    });
    expect(del.statusCode).toBe(200);
    const after = await app.inject({
      method: "GET",
      url: `/api/transcribe/transcripts/${id}`,
      headers: auth,
    });
    expect(after.statusCode).toBe(404);
    const list = await app.inject({
      method: "GET",
      url: "/api/transcribe/transcripts",
      headers: auth,
    });
    expect(list.json().transcripts).toEqual([]);
  });

  it("renames a speaker across all segments and can clear the label", async () => {
    const { app, auth } = await testApp();
    const created = await createTranscript(app, {
      segments: [
        { speaker: "SPEAKER_00", startMs: 0, endMs: 5_000, text: "Hallo." },
        { speaker: "SPEAKER_01", startMs: 5_000, endMs: 9_000, text: "Hi." },
        { speaker: "SPEAKER_00", startMs: 9_000, endMs: 12_000, text: "Wieder hallo." },
      ],
    });
    const id = created.json().transcript.id;

    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/transcribe/transcripts/${id}/speakers`,
      headers: auth,
      payload: { from: "SPEAKER_00", to: "Manfred" },
    });
    expect(renamed.statusCode).toBe(200);
    const segs = renamed.json().segments;
    expect(segs[0].speaker).toBe("Manfred");
    expect(segs[1].speaker).toBe("SPEAKER_01");
    expect(segs[2].speaker).toBe("Manfred");

    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/transcribe/transcripts/${id}/speakers`,
      headers: auth,
      payload: { from: "Manfred", to: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().segments[0].speaker).toBeNull();
    expect(cleared.json().segments[2].speaker).toBeNull();
    expect(cleared.json().segments[1].speaker).toBe("SPEAKER_01");
  });
});

describe("transcribe cloud STT", () => {
  it("answers 424 when no endpoint/key is configured", async () => {
    const { app, auth } = await testApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/transcribe/stt",
      headers: { ...auth, "content-type": "audio/wav" },
      payload: Buffer.from("RIFFfake"),
    });
    expect(res.statusCode).toBe(424);
  });

  it("proxies audio to the deployment endpoint with the deployment key", async () => {
    const seen: { url: string; auth?: string; body?: unknown }[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      seen.push({
        url,
        auth: (init?.headers as Record<string, string>)?.authorization,
        body: init?.body,
      });
      return json({ text: "transcribed" });
    });
    const config = sttConfig({
      MODULE_TRANSCRIBE_STT_URL: "https://stt.test/v1/audio/transcriptions",
      MODULE_TRANSCRIBE_STT_KEY: "dep-key",
    });
    const { app, auth } = await testApp({ config, fetchImpl });
    const res = await app.inject({
      method: "POST",
      url: "/api/transcribe/stt",
      headers: { ...auth, "content-type": "audio/wav" },
      payload: Buffer.from("RIFFfake"),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: "transcribed" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://stt.test/v1/audio/transcriptions");
    expect(seen[0]?.auth).toBe("Bearer dep-key");
    expect(seen[0]?.body).toEqual(Buffer.from("RIFFfake"));
  });

  it("prefers the per-user key and endpoint over the deployment config", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      seen.push({
        url,
        auth: (init?.headers as Record<string, string>)?.authorization,
      });
      return json({ text: "own" });
    });
    const config = sttConfig({
      MODULE_TRANSCRIBE_STT_URL: "https://dep.test/stt",
      MODULE_TRANSCRIBE_STT_KEY: "dep-key",
    });
    const { app, auth } = await testApp({ config, fetchImpl });

    const put = await app.inject({
      method: "PUT",
      url: "/api/transcribe/settings",
      headers: auth,
      payload: { apiKey: "own-key", endpoint: "https://own.test/stt" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().cloud.hasOwnCredential).toBe(true);
    expect(JSON.stringify(put.json())).not.toContain("own-key");

    const res = await app.inject({
      method: "POST",
      url: "/api/transcribe/stt",
      headers: { ...auth, "content-type": "audio/wav" },
      payload: Buffer.from("RIFFfake"),
    });
    expect(res.statusCode).toBe(200);
    expect(seen[0]?.url).toBe("https://own.test/stt");
    expect(seen[0]?.auth).toBe("Bearer own-key");
  });

  it("maps upstream failures to a defined error", async () => {
    const fetchImpl = fakeFetch(async () => json({ error: "boom" }, 500));
    const config = sttConfig({
      MODULE_TRANSCRIBE_STT_URL: "https://stt.test/stt",
      MODULE_TRANSCRIBE_STT_KEY: "dep-key",
    });
    const { app, auth } = await testApp({ config, fetchImpl });
    const res = await app.inject({
      method: "POST",
      url: "/api/transcribe/stt",
      headers: { ...auth, "content-type": "audio/wav" },
      payload: Buffer.from("RIFFfake"),
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("stt_upstream");
    expect(res.json().upstreamStatus).toBe(500);
  });
});

describe("transcribe settings", () => {
  it("persists the backend preference and reports key status without plaintext", async () => {
    const { app, auth } = await testApp();
    const put = await app.inject({
      method: "PUT",
      url: "/api/transcribe/settings",
      headers: auth,
      payload: { backend: "cloud", apiKey: "sekrit" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().backend).toBe("cloud");
    expect(put.json().cloud.hasOwnCredential).toBe(true);
    expect(JSON.stringify(put.json())).not.toContain("sekrit");

    const get = await app.inject({ method: "GET", url: "/api/transcribe/settings", headers: auth });
    expect(get.json().backend).toBe("cloud");
    expect(get.json().cloud.hasOwnCredential).toBe(true);

    const cleared = await app.inject({
      method: "PUT",
      url: "/api/transcribe/settings",
      headers: auth,
      payload: { clearCredential: true },
    });
    expect(cleared.json().cloud.hasOwnCredential).toBe(false);
  });
});

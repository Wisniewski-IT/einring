import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../config.js";
import { openStore } from "../../db.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "../../test-utils.js";
import { EinGit, runGit } from "./git.js";
import { ttsCacheSeed } from "./tts.js";

// Real git subprocesses exceed the 5s default under full-suite parallelism.
vi.setConfig({ testTimeout: 30_000 });

async function git(cwd: string, args: string[]) {
  return (await runGit(args, { cwd })).toString("utf8").trim();
}

function writeSeedFile(seed: string, path: string, content: string) {
  const target = join(seed, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

async function fileRemoteFixture(files: Record<string, string>, repoPath = "o/r") {
  const dir = mkdtempSync(join(tmpdir(), "einnote-api-git-"));
  const remotes = join(dir, "remotes");
  const remote = join(remotes, ...repoPath.split("/")).concat(".git");
  const seed = join(dir, "seed");
  mkdirSync(dirname(remote), { recursive: true });
  await git(dir, ["init", "--bare", remote]);
  await git(dir, ["init", seed]);
  await git(seed, ["config", "user.email", "test@example.invalid"]);
  await git(seed, ["config", "user.name", "Test"]);
  for (const [path, content] of Object.entries(files)) writeSeedFile(seed, path, content);
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "initial"]);
  await git(seed, ["push", remote, "HEAD:refs/heads/main"]);
  await git(dir, ["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/main"]);
  return { dir, remote, remotesUrl: pathToFileURL(remotes).toString() };
}

function tempConfig(extra: Record<string, string> = {}) {
  return loadConfig({
    ...testEnv(),
    DATA_DIR: mkdtempSync(join(tmpdir(), "einnote-api-data-")),
    ...extra,
  });
}

const jsonHeaders = (auth: Record<string, string>) => ({
  ...auth,
  "content-type": "application/json",
});

async function seedNote(store: Awaited<ReturnType<typeof testApp>>["store"], sub = TEST_USER.sub) {
  const source = store.createEinnoteSource({
    id: randomUUID(),
    sub,
    backend: "github",
    owner: "o",
    repo: "r",
    branch: "main",
  });
  const note = store.createEinnoteNote({
    id: randomUUID(),
    sub,
    sourceId: source.id,
    path: "a.md",
    mirrorContent: "hello\n",
    mirrorRev: 1,
    baseCommitSha: null,
    baseBlobSha: null,
    lastRemoteBlobSha: null,
    syncState: "synced",
  });
  return { source, note };
}

describe("einnote API", () => {
  it("scopes sources, notes and mirror writes to the caller", async () => {
    const { app, store, auth } = await testApp({
      verifyToken: async (token) => (token === "other-token" ? { sub: "other-user" } : TEST_USER),
    });
    const other = { authorization: "Bearer other-token" };
    const { source, note } = await seedNote(store);

    expect(
      (await app.inject({ method: "GET", url: "/api/einnote/sources", headers: auth })).json()
        .sources,
    ).toHaveLength(1);
    expect(
      (await app.inject({ method: "GET", url: "/api/einnote/sources", headers: other })).json()
        .sources,
    ).toHaveLength(0);
    expect(
      (await app.inject({ method: "GET", url: `/api/einnote/notes/${note.id}`, headers: other }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/einnote/sources/${source.id}`,
          headers: other,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/einnote/notes",
          headers: { authorization: "" },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("writes mirror content immediately and rejects stale mirror revisions", async () => {
    const { app, store, auth } = await testApp();
    const { note } = await seedNote(store);
    const write = await app.inject({
      method: "PUT",
      url: `/api/einnote/notes/${note.id}/content`,
      headers: jsonHeaders(auth),
      payload: { content: "changed\n", mirrorRev: 1 },
    });
    expect(write.statusCode).toBe(200);
    expect(write.json().note.mirrorRev).toBe(2);
    expect(write.json().note.syncState).toBe("local_changes");
    const stale = await app.inject({
      method: "PUT",
      url: `/api/einnote/notes/${note.id}/content`,
      headers: jsonHeaders(auth),
      payload: { content: "stale\n", mirrorRev: 1 },
    });
    expect(stale.statusCode).toBe(409);
    expect(store.getEinnoteNote(TEST_USER.sub, note.id)?.mirrorContent).toBe("changed\n");
  });

  it("validates content bounds and never serializes connector secrets", async () => {
    const { app, store, secrets, auth, config } = await testApp();
    const token = "ghp_secret-token";
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: "https://github.com",
      secretSealed: secrets.seal(token),
    });
    const { note } = await seedNote(store);
    const tooLarge = await app.inject({
      method: "PUT",
      url: `/api/einnote/notes/${note.id}/content`,
      headers: jsonHeaders(auth),
      payload: {
        content: "x".repeat(
          config.moduleEnv.MODULE_EINNOTE_MAX_NOTE_BYTES
            ? Number(config.moduleEnv.MODULE_EINNOTE_MAX_NOTE_BYTES) + 1
            : 1024 * 1024 + 1,
        ),
        mirrorRev: 1,
      },
    });
    expect(tooLarge.statusCode).toBe(422);
    for (const url of [
      "/api/einnote/sources",
      "/api/einnote/notes",
      `/api/einnote/notes/${note.id}`,
    ]) {
      const res = await app.inject({ method: "GET", url, headers: auth });
      expect(res.body).not.toContain(token);
      expect(res.body).not.toContain("secret");
    }
  });

  it("creates a source, browses nested Markdown and registers multiple notes", async () => {
    const f = await fileRemoteFixture({
      "root.md": "root\n",
      "notes/a.md": "alpha\n",
      "notes/b.md": "beta\n",
      "notes/ignore.txt": "text\n",
    });
    const { app, store, secrets, auth } = await testApp({ config: tempConfig() });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: f.remotesUrl,
      secretSealed: secrets.seal("ghp_local-test-token"),
    });

    const created = await app.inject({
      method: "POST",
      url: "/api/einnote/sources",
      headers: jsonHeaders(auth),
      payload: { owner: "o", repo: "r", branch: "main", paths: ["notes/a.md"] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().invalidPaths).toEqual([]);
    expect(created.json().notes).toHaveLength(1);
    const sourceId = created.json().source.id;

    const rootTree = await app.inject({
      method: "GET",
      url: `/api/einnote/sources/${sourceId}/tree`,
      headers: auth,
    });
    expect(rootTree.statusCode).toBe(200);
    expect(rootTree.json().entries).toContainEqual({ type: "tree", path: "notes" });
    expect(rootTree.json().entries).toContainEqual({ type: "blob", path: "root.md" });
    expect(rootTree.body).not.toContain("ghp_local-test-token");

    const nestedTree = await app.inject({
      method: "GET",
      url: `/api/einnote/sources/${sourceId}/tree?path=notes`,
      headers: auth,
    });
    expect(nestedTree.statusCode).toBe(200);
    expect(nestedTree.json().entries).toContainEqual({ type: "blob", path: "notes/a.md" });
    expect(nestedTree.json().entries).toContainEqual({ type: "blob", path: "notes/b.md" });
    expect(nestedTree.body).not.toContain("notes/notes/a.md");
    expect(nestedTree.body).not.toContain("ignore.txt");

    const registered = await app.inject({
      method: "POST",
      url: `/api/einnote/sources/${sourceId}/notes`,
      headers: jsonHeaders(auth),
      payload: { path: "notes/b.md" },
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json().note.mirrorContent).toBe("beta\n");

    for (const path of ["../outside.md", "notes/ignore.txt", "notes/missing.md"]) {
      const rejected = await app.inject({
        method: "POST",
        url: `/api/einnote/sources/${sourceId}/notes`,
        headers: jsonHeaders(auth),
        payload: { path },
      });
      expect([400, 422]).toContain(rejected.statusCode);
    }
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/einnote/sources/${sourceId}/notes`,
          headers: jsonHeaders(auth),
          payload: { path: "notes/b.md" },
        })
      ).statusCode,
    ).toBe(409);

    const notes = await app.inject({ method: "GET", url: "/api/einnote/notes", headers: auth });
    expect(notes.json().notes).toHaveLength(2);
    expect(
      notes
        .json()
        .notes.map((n: { path: string }) => n.path)
        .sort(),
    ).toEqual(["notes/a.md", "notes/b.md"]);

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/einnote/notes/${registered.json().note.id}`,
      headers: auth,
    });
    expect(removed.statusCode).toBe(200);
    expect(
      (await git(f.dir, ["--git-dir", f.remote, "cat-file", "blob", "HEAD:notes/b.md"])).trim(),
    ).toBe("beta");
  });

  it("keeps deployment templates inactive until a user explicitly adopts them", async () => {
    const f = await fileRemoteFixture({ "notes/a.md": "alpha\n" });
    const templates = JSON.stringify([
      { owner: "o", repo: "r", branch: "main", paths: ["notes/a.md"], label: "Team notes" },
    ]);
    const { app, store, secrets, auth } = await testApp({
      config: tempConfig({ MODULE_EINNOTE_TEMPLATES: templates }),
      verifyToken: async (token) => (token === "other-token" ? { sub: "other-user" } : TEST_USER),
    });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: f.remotesUrl,
      secretSealed: secrets.seal("ghp_template-token"),
    });

    const before = await app.inject({ method: "GET", url: "/api/einnote/sources", headers: auth });
    expect(before.json().sources).toEqual([]);
    expect(before.json().templates).toHaveLength(1);
    expect(before.json().templates[0].label).toBe("Team notes");
    expect(before.body).not.toContain("ghp_template-token");

    const adopted = await app.inject({
      method: "POST",
      url: "/api/einnote/templates/0/adopt",
      headers: auth,
    });
    expect(adopted.statusCode).toBe(200);
    expect(adopted.json().notes).toHaveLength(1);
    expect(adopted.json().invalidPaths).toEqual([]);

    const other = { authorization: "Bearer other-token" };
    const otherSources = await app.inject({
      method: "GET",
      url: "/api/einnote/sources",
      headers: other,
    });
    expect(otherSources.json().sources).toEqual([]);

    const again = await app.inject({
      method: "POST",
      url: "/api/einnote/templates/0/adopt",
      headers: auth,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().notes).toEqual([]);
    expect(again.json().invalidPaths).toEqual([]);
    expect(
      (await app.inject({ method: "GET", url: "/api/einnote/sources", headers: auth })).json()
        .sources,
    ).toHaveLength(1);
  });

  it("rejects invalid refs and note paths without creating state", async () => {
    const { app, store, secrets, auth } = await testApp({ config: tempConfig() });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: "https://github.com",
      secretSealed: secrets.seal("ghp_validation-token"),
    });
    for (const branch of ["bad..branch", "feature/", ".hidden", "bad lock.lock", "bad\branch"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/einnote/sources",
        headers: jsonHeaders(auth),
        payload: { owner: "o", repo: "r", branch },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(store.listEinnoteSources(TEST_USER.sub)).toEqual([]);
  });

  it("does not activate a template when the user has no GitHub credential", async () => {
    const templates = JSON.stringify([
      { owner: "o", repo: "r", branch: "main", paths: ["notes/a.md"] },
    ]);
    const { app, store, auth } = await testApp({
      config: tempConfig({ MODULE_EINNOTE_TEMPLATES: templates }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/einnote/templates/0/adopt",
      headers: auth,
    });
    expect(res.statusCode).toBe(424);
    expect(store.listEinnoteSources(TEST_USER.sub)).toEqual([]);
  });

  it("answers credential-absent source creation with 424 and stores no source", async () => {
    const { app, store, auth } = await testApp({ config: tempConfig() });
    const res = await app.inject({
      method: "POST",
      url: "/api/einnote/sources",
      headers: jsonHeaders(auth),
      payload: { owner: "o", repo: "r", branch: "main" },
    });
    expect(res.statusCode).toBe(424);
    expect(res.body).not.toContain("secret");
    expect(store.listEinnoteSources(TEST_USER.sub)).toEqual([]);
  });

  it("rejects malformed template configuration at startup", async () => {
    const templates = JSON.stringify([
      { owner: "o", repo: "r", branch: "bad..branch", paths: ["notes/a.md"] },
    ]);
    await expect(
      testApp({ config: tempConfig({ MODULE_EINNOTE_TEMPLATES: templates }) }),
    ).rejects.toThrow(/Invalid config for module "einnote"/);
  });

  it("lists connection repositories and branches without exposing the token", async () => {
    const token = "ghp_secret-token";
    const seenAuth: string[] = [];
    const { app, store, secrets, auth } = await testApp({
      fetchImpl: fakeFetch((url, init) => {
        seenAuth.push(String((init?.headers as Record<string, string>)?.Authorization ?? ""));
        if (url.startsWith("https://api.github.com/user/repos"))
          return json([
            {
              name: "r",
              full_name: "o/r",
              private: false,
              default_branch: "main",
              owner: { login: "o" },
            },
          ]);
        if (url.startsWith("https://api.github.com/repos/o/r/branches"))
          return json([{ name: "main" }, { name: "dev" }]);
        return json({ error: "unexpected" }, 404);
      }),
    });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: "https://github.com",
      secretSealed: secrets.seal(token),
    });

    const repos = await app.inject({ method: "GET", url: "/api/einnote/repos", headers: auth });
    expect(repos.statusCode).toBe(200);
    expect(repos.json().repos).toEqual([
      { owner: "o", name: "r", fullName: "o/r", defaultBranch: "main", private: false },
    ]);
    expect(repos.body).not.toContain(token);
    expect(seenAuth).toContain(`Bearer ${token}`);

    const branches = await app.inject({
      method: "GET",
      url: "/api/einnote/repos/o/r/branches",
      headers: auth,
    });
    expect(branches.statusCode).toBe(200);
    expect(branches.json().branches).toEqual(["main", "dev"]);
    expect(branches.body).not.toContain(token);
  });

  it("rejects repository listing without a connection and validates params", async () => {
    const { app, auth } = await testApp();
    const noCred = await app.inject({ method: "GET", url: "/api/einnote/repos", headers: auth });
    expect(noCred.statusCode).toBe(424);
    expect(noCred.body).not.toContain("secret");
    const badBranchList = await app.inject({
      method: "GET",
      url: "/api/einnote/repos/not%20valid!/r/branches",
      headers: auth,
    });
    expect(badBranchList.statusCode).toBe(400);
    const noCredBranches = await app.inject({
      method: "GET",
      url: "/api/einnote/repos/o/r/branches",
      headers: auth,
    });
    expect(noCredBranches.statusCode).toBe(424);
  });

  it("scopes repository listing to the caller credential", async () => {
    const { app, store, secrets, auth } = await testApp({
      verifyToken: async (token) => (token === "other-token" ? { sub: "other-user" } : TEST_USER),
      fetchImpl: fakeFetch((url) => {
        if (url.startsWith("https://api.github.com/user/repos"))
          return json([
            { name: "r", full_name: "o/r", owner: { login: "o" }, default_branch: "main" },
          ]);
        return json({ error: "unexpected" }, 404);
      }),
    });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: "https://github.com",
      secretSealed: secrets.seal("ghp_one"),
    });
    const other = { authorization: "Bearer other-token" };
    const res = await app.inject({ method: "GET", url: "/api/einnote/repos", headers: other });
    expect(res.statusCode).toBe(424);
    const mine = await app.inject({ method: "GET", url: "/api/einnote/repos", headers: auth });
    expect(mine.statusCode).toBe(200);
  });

  it("builds clone URLs from the host origin even for path-bearing connection URLs", () => {
    expect(EinGit.repoUrl("https://github.com/SomeUser", "o", "r")).toBe(
      "https://github.com/o/r.git",
    );
    expect(EinGit.repoUrl("https://github.com", "o", "r")).toBe("https://github.com/o/r.git");
    expect(EinGit.repoUrl("https://ghes.example.com/", "o", "r")).toBe(
      "https://ghes.example.com/o/r.git",
    );
    expect(EinGit.repoUrl("file:///tmp/remotes", "o", "r")).toBe("file:///tmp/remotes/o/r.git");
    expect(
      EinGit.repoUrl("https://example.com/gitlab", "group/sub", "notes", {
        preserveInstancePath: true,
      }),
    ).toBe("https://example.com/gitlab/group/sub/notes.git");
    expect(EinGit.repoUrl("https://example.com/gitlab", "group/sub", "notes")).toBe(
      "https://example.com/group/sub/notes.git",
    );
  });

  it("migrates existing sources by adding nullable external identity columns", () => {
    const dir = mkdtempSync(join(tmpdir(), "einnote-db-migration-"));
    const path = join(dir, "einring.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE einnote_sources (
      id TEXT PRIMARY KEY, sub TEXT NOT NULL, backend TEXT NOT NULL DEFAULT 'github',
      owner TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_sync_at TEXT, last_sync_error TEXT, last_commit_sha TEXT,
      UNIQUE(sub, backend, owner, repo, branch)
    )`);
    old.exec(
      "INSERT INTO einnote_sources (id, sub, backend, owner, repo, branch) VALUES ('s1', 'user-1', 'github', 'o', 'r', 'main')",
    );
    old.close();

    const store = openStore(path);
    const existing = store.listEinnoteSources(TEST_USER.sub);
    expect(existing).toHaveLength(1);
    expect(existing[0]?.externalId ?? null).toBeNull();
    expect(existing[0]?.instanceUrl ?? null).toBeNull();
    store.createEinnoteSource({
      id: "s2",
      sub: TEST_USER.sub,
      backend: "gitlab",
      owner: "group/sub",
      repo: "notes",
      branch: "main",
      externalId: "17",
      instanceUrl: "https://gitlab.test",
    });
    const gitlab = store.getEinnoteSource(TEST_USER.sub, "s2");
    expect(gitlab?.externalId).toBe("17");
    expect(gitlab?.instanceUrl).toBe("https://gitlab.test");
    store.close();
  });
});

describe("einnote TTS API", () => {
  it("lists the default voice catalog without urls or hashes (FR-009)", async () => {
    const { app, auth } = await testApp({ config: tempConfig() });
    const res = await app.inject({ method: "GET", url: "/api/einnote/tts/voices", headers: auth });
    expect(res.statusCode).toBe(200);
    const voices = res.json().voices;
    expect(voices.length).toBeGreaterThanOrEqual(8);
    for (const lang of ["de", "en", "fr", "ru"]) {
      expect(
        voices.filter((v: { language: string }) => v.language === lang).length,
      ).toBeGreaterThanOrEqual(1);
    }
    expect(voices[0].url).toBeUndefined();
    expect(voices[0].sha256).toBeUndefined();
    expect(voices[0]).toMatchObject({ id: expect.any(String), label: expect.any(String) });
  });

  it("rejects invalid synthesize requests before any generation (T004)", async () => {
    const { app, auth } = await testApp({ config: tempConfig() });
    const post = (payload: object) =>
      app.inject({
        method: "POST",
        url: "/api/einnote/tts/synthesize",
        headers: jsonHeaders(auth),
        payload,
      });
    expect((await post({})).statusCode).toBe(400);
    expect((await post({ text: "hi" })).statusCode).toBe(400);
    const unknown = await post({ text: "hello", voice: "no-such-voice" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe("unknown_voice");
    const empty = await post({ text: "   ", voice: "en-ryan-low" });
    expect(empty.statusCode).toBe(422);
    expect(empty.json().error).toBe("empty");
    const long = await post({ text: "x".repeat(2001), voice: "en-ryan-low" });
    expect(long.statusCode).toBe(422);
    expect(long.json().error).toBe("too_long");
  });

  it("serves cached audio without generation (FR-010)", async () => {
    const config = tempConfig();
    const cacheDir = join(config.DATA_DIR, "einnote", "tts", "cache");
    ttsCacheSeed(cacheDir, "en-ryan-low", "cached sentence", Buffer.from("cached-audio"));
    const { app, auth } = await testApp({ config });
    const res = await app.inject({
      method: "POST",
      url: "/api/einnote/tts/synthesize",
      headers: jsonHeaders(auth),
      payload: { text: "cached sentence", voice: "en-ryan-low" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/ogg");
    expect(res.rawPayload.toString()).toBe("cached-audio");
  });

  it("stores and resets the per-note language override, scoped per user (FR-006)", async () => {
    const { app, store, auth } = await testApp({
      config: tempConfig(),
      verifyToken: async (token) => (token === "other-token" ? { sub: "other-user" } : TEST_USER),
    });
    const { note } = await seedNote(store);
    const put = (language: string | null, headers: Record<string, string> = auth) =>
      app.inject({
        method: "PUT",
        url: `/api/einnote/notes/${note.id}/tts-language`,
        headers: jsonHeaders(headers),
        payload: { language },
      });
    expect((await put("fr")).statusCode).toBe(200);
    const fetched = await app.inject({
      method: "GET",
      url: `/api/einnote/notes/${note.id}`,
      headers: auth,
    });
    expect(fetched.json().note.ttsLanguage).toBe("fr");
    expect((await put("not a language")).statusCode).toBe(400);
    expect((await put(null)).json().note.ttsLanguage).toBeNull();
    expect((await put("de", { authorization: "Bearer other-token" })).statusCode).toBe(404);
  });

  it("roundtrips per-user voice preferences and validates voice ids (FR-007)", async () => {
    const { app, auth } = await testApp({
      config: tempConfig(),
      verifyToken: async (token) => (token === "other-token" ? { sub: "other-user" } : TEST_USER),
    });
    const other = { authorization: "Bearer other-token" };
    const get = (headers = auth) =>
      app.inject({ method: "GET", url: "/api/einnote/tts/preferences", headers });
    expect((await get()).json().voices).toEqual({});
    const put = await app.inject({
      method: "PUT",
      url: "/api/einnote/tts/preferences",
      headers: jsonHeaders(auth),
      payload: { voices: { de: "de-ramona-low", en: "en-ryan-low" } },
    });
    expect(put.statusCode).toBe(200);
    expect((await get()).json().voices).toEqual({ de: "de-ramona-low", en: "en-ryan-low" });
    expect((await get(other)).json().voices).toEqual({});
    const badVoice = await app.inject({
      method: "PUT",
      url: "/api/einnote/tts/preferences",
      headers: jsonHeaders(auth),
      payload: { voices: { de: "no-such-voice" } },
    });
    expect(badVoice.statusCode).toBe(422);
    const badShape = await app.inject({
      method: "PUT",
      url: "/api/einnote/tts/preferences",
      headers: jsonHeaders(auth),
      payload: { voices: { "not valid!!": "de-ramona-low" } },
    });
    expect(badShape.statusCode).toBe(400);
  });

  it("drops preferences pointing at voices removed from the catalog", async () => {
    const { app, store, auth } = await testApp({ config: tempConfig() });
    store.saveModuleSettings(
      TEST_USER.sub,
      "einnote-tts",
      JSON.stringify({ voices: { de: "de-ramona-low", en: "removed-voice" } }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/einnote/tts/preferences",
      headers: auth,
    });
    expect(res.json().voices).toEqual({ de: "de-ramona-low" });
  });
});

describe("einnote GitLab backend", () => {
  const GITLAB_TOKEN = "gitlab-test-token";
  const PROJECT_PATH = "group/sub/notes";

  function saveGitlabCredential(
    store: Awaited<ReturnType<typeof testApp>>["store"],
    secrets: Awaited<ReturnType<typeof testApp>>["secrets"],
    url: string,
  ) {
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "gitlab",
      url,
      secretSealed: secrets.seal(GITLAB_TOKEN),
    });
  }

  function gitlabRestFixture(bases: string | string[], projectPath = PROJECT_PATH) {
    const baseList = Array.isArray(bases) ? bases : [bases];
    const state = {
      projectId: 17,
      projectStatus: 200,
      branchStatus: 200,
      canPush: true,
      calls: [] as string[],
    };
    const fetchImpl = fakeFetch((url) => {
      state.calls.push(url);
      for (const base of baseList) {
        const api = `${base}/api/v4`;
        if (url === `${api}/projects/${encodeURIComponent(projectPath)}`) {
          if (state.projectStatus !== 200) return json({}, state.projectStatus);
          return json({
            id: state.projectId,
            path: projectPath.split("/").at(-1),
            path_with_namespace: projectPath,
            name: "notes",
            name_with_namespace: "group / sub / notes",
            default_branch: "main",
            web_url: `${base}/${projectPath}`,
            http_url_to_repo: `${base}/${projectPath}.git`,
          });
        }
        if (url === `${api}/projects/17/repository/branches/${encodeURIComponent("main")}`) {
          if (state.branchStatus !== 200) return json({}, state.branchStatus);
          return json({ name: "main", can_push: state.canPush, default: true });
        }
      }
      return json({ error: `unexpected ${url}` }, 404);
    });
    return { fetchImpl, state };
  }

  const createGitlabSource = (
    app: Awaited<ReturnType<typeof testApp>>["app"],
    auth: Record<string, string>,
    overrides: Record<string, unknown> = {},
  ) =>
    app.inject({
      method: "POST",
      url: "/api/einnote/sources",
      headers: jsonHeaders(auth),
      payload: { backend: "gitlab", projectPath: PROJECT_PATH, branch: "main", ...overrides },
    });

  it("creates a nested-path source without GitHub, edits it and syncs one non-force commit (SC-004)", async () => {
    const f = await fileRemoteFixture({ "notes/a.md": "alpha\n" }, PROJECT_PATH);
    const api = gitlabRestFixture(f.remotesUrl);
    const { app, store, secrets, auth } = await testApp({
      config: tempConfig(),
      fetchImpl: api.fetchImpl,
    });
    saveGitlabCredential(store, secrets, f.remotesUrl);

    const created = await createGitlabSource(app, auth, { paths: ["notes/a.md"] });
    expect(created.statusCode).toBe(201);
    expect(created.json().invalidPaths).toEqual([]);
    expect(created.json().notes).toHaveLength(1);
    const source = created.json().source;
    expect(source).toMatchObject({
      backend: "gitlab",
      owner: "group/sub",
      repo: "notes",
      branch: "main",
      instanceUrl: f.remotesUrl,
    });
    expect(created.body).not.toContain(GITLAB_TOKEN);

    const note = created.json().notes[0];
    const write = await app.inject({
      method: "PUT",
      url: `/api/einnote/notes/${note.id}/content`,
      headers: jsonHeaders(auth),
      payload: { content: "alpha local\n", mirrorRev: note.mirrorRev },
    });
    expect(write.statusCode).toBe(200);
    const before = Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]));
    const sync = await app.inject({
      method: "POST",
      url: `/api/einnote/sources/${source.id}/sync`,
      headers: auth,
    });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().result).toMatchObject({ status: "ok", committed: 1 });
    expect(await git(f.dir, ["--git-dir", f.remote, "cat-file", "blob", "HEAD:notes/a.md"])).toBe(
      "alpha local",
    );
    expect(Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]))).toBe(
      before + 1,
    );
    expect(sync.body).not.toContain(GITLAB_TOKEN);
  });

  it("rejects missing backends, malformed input, missing projects and non-pushable branches (FR-015, FR-016)", async () => {
    const f = await fileRemoteFixture({ "notes/a.md": "alpha\n" }, PROJECT_PATH);
    const api = gitlabRestFixture(f.remotesUrl);
    const { app, store, secrets, auth } = await testApp({
      config: tempConfig(),
      fetchImpl: api.fetchImpl,
    });

    expect((await createGitlabSource(app, auth)).statusCode).toBe(424);
    expect((await createGitlabSource(app, auth, { projectPath: "group" })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/einnote/sources",
          headers: jsonHeaders(auth),
          payload: { backend: "gitlab", owner: "group/sub", repo: "notes", branch: "main" },
        })
      ).statusCode,
    ).toBe(400);

    saveGitlabCredential(store, secrets, f.remotesUrl);
    api.state.projectStatus = 404;
    expect((await createGitlabSource(app, auth)).statusCode).toBe(404);
    api.state.projectStatus = 200;
    api.state.canPush = false;
    const readOnly = await createGitlabSource(app, auth);
    expect(readOnly.statusCode).toBe(422);
    expect(readOnly.json().error).toBe("branch not pushable");
    api.state.canPush = true;
    api.state.branchStatus = 404;
    expect((await createGitlabSource(app, auth)).statusCode).toBe(422);
    expect(store.listEinnoteSources(TEST_USER.sub)).toEqual([]);
  });

  it("lets GitHub and GitLab sources coexist and blocks same-path duplicates across an instance switch (FR-020, FR-023)", async () => {
    const githubRepo = await fileRemoteFixture({ "a.md": "github\n" }, "o/r");
    const gitlabRepo = await fileRemoteFixture({ "a.md": "gitlab\n" }, "o/r");
    const gitlabSecond = await fileRemoteFixture({ "a.md": "gitlab second\n" }, "o/r");
    const api = gitlabRestFixture([gitlabRepo.remotesUrl, gitlabSecond.remotesUrl], "o/r");
    const { app, store, secrets, auth } = await testApp({
      config: tempConfig(),
      fetchImpl: api.fetchImpl,
    });
    store.saveServiceCredential({
      sub: TEST_USER.sub,
      service: "github",
      url: githubRepo.remotesUrl,
      secretSealed: secrets.seal("github-test-token"),
    });
    saveGitlabCredential(store, secrets, gitlabRepo.remotesUrl);

    const github = await app.inject({
      method: "POST",
      url: "/api/einnote/sources",
      headers: jsonHeaders(auth),
      payload: { owner: "o", repo: "r", branch: "main" },
    });
    expect(github.statusCode).toBe(201);
    const gitlab = await createGitlabSource(app, auth, { projectPath: "o/r" });
    expect(gitlab.statusCode).toBe(201);
    expect(gitlab.json().source.backend).toBe("gitlab");
    expect(
      store
        .listEinnoteSources(TEST_USER.sub)
        .map((s) => s.backend)
        .sort(),
    ).toEqual(["github", "gitlab"]);

    saveGitlabCredential(store, secrets, gitlabSecond.remotesUrl);
    const duplicate = await createGitlabSource(app, auth, { projectPath: "o/r" });
    expect(duplicate.statusCode).toBe(409);
    expect(store.listEinnoteSources(TEST_USER.sub)).toHaveLength(2);
  });

  it("keeps mismatching or retargeted GitLab sources unavailable while mirror content stays readable (FR-019, FR-022)", async () => {
    const f = await fileRemoteFixture({ "notes/a.md": "alpha\n" }, PROJECT_PATH);
    const other = await fileRemoteFixture({ "notes/a.md": "other\n" }, PROJECT_PATH);
    const api = gitlabRestFixture([f.remotesUrl, other.remotesUrl]);
    const { app, store, secrets, auth } = await testApp({
      config: tempConfig(),
      fetchImpl: api.fetchImpl,
    });
    saveGitlabCredential(store, secrets, f.remotesUrl);
    const created = await createGitlabSource(app, auth, { paths: ["notes/a.md"] });
    expect(created.statusCode).toBe(201);
    const source = created.json().source;
    const note = created.json().notes[0];

    saveGitlabCredential(store, secrets, other.remotesUrl);
    api.state.calls = [];
    const tree = await app.inject({
      method: "GET",
      url: `/api/einnote/sources/${source.id}/tree`,
      headers: auth,
    });
    expect(tree.statusCode).toBe(424);
    expect(api.state.calls.some((url) => url.includes("/api/v4/projects/"))).toBe(false);
    const sync = await app.inject({
      method: "POST",
      url: `/api/einnote/sources/${source.id}/sync`,
      headers: auth,
    });
    expect(sync.json().result.status).toBe("error");
    const read = await app.inject({
      method: "GET",
      url: `/api/einnote/notes/${note.id}`,
      headers: auth,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().note.mirrorContent).toBe("alpha\n");

    saveGitlabCredential(store, secrets, f.remotesUrl);
    api.state.projectId = 18;
    const retargeted = await app.inject({
      method: "GET",
      url: `/api/einnote/sources/${source.id}/tree`,
      headers: auth,
    });
    expect(retargeted.statusCode).toBe(424);
    const retargetedSync = await app.inject({
      method: "POST",
      url: `/api/einnote/sources/${source.id}/sync`,
      headers: auth,
    });
    expect(retargetedSync.json().result.status).toBe("error");
  });

  it("adopts GitLab templates through validation and reuses only the matching source (FR-021)", async () => {
    const f = await fileRemoteFixture({ "notes/a.md": "alpha\n" }, PROJECT_PATH);
    const api = gitlabRestFixture(f.remotesUrl);
    const templates = JSON.stringify([
      {
        backend: "gitlab",
        projectPath: PROJECT_PATH,
        branch: "main",
        paths: ["notes/a.md"],
        label: "GitLab notes",
      },
    ]);
    const { app, store, secrets, auth } = await testApp({
      config: tempConfig({ MODULE_EINNOTE_TEMPLATES: templates }),
      fetchImpl: api.fetchImpl,
    });
    saveGitlabCredential(store, secrets, f.remotesUrl);

    const before = await app.inject({ method: "GET", url: "/api/einnote/sources", headers: auth });
    expect(before.json().templates[0]).toMatchObject({
      backend: "gitlab",
      projectPath: PROJECT_PATH,
      label: "GitLab notes",
    });
    const adopted = await app.inject({
      method: "POST",
      url: "/api/einnote/templates/0/adopt",
      headers: auth,
    });
    expect(adopted.statusCode).toBe(200);
    expect(adopted.json().source).toMatchObject({
      backend: "gitlab",
      owner: "group/sub",
      repo: "notes",
      instanceUrl: f.remotesUrl,
    });
    expect(adopted.json().notes).toHaveLength(1);

    const again = await app.inject({
      method: "POST",
      url: "/api/einnote/templates/0/adopt",
      headers: auth,
    });
    expect(again.statusCode).toBe(200);
    expect(store.listEinnoteSources(TEST_USER.sub)).toHaveLength(1);
  });
});

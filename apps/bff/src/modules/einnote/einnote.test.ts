import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../config.js";
import { fakeFetch, json, TEST_USER, testApp, testEnv } from "../../test-utils.js";
import { EinGit, runGit } from "./git.js";

async function git(cwd: string, args: string[]) {
  return (await runGit(args, { cwd })).toString("utf8").trim();
}

function writeSeedFile(seed: string, path: string, content: string) {
  const target = join(seed, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

async function fileRemoteFixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "einnote-api-git-"));
  const remotes = join(dir, "remotes");
  const remote = join(remotes, "o", "r.git");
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
  });
});

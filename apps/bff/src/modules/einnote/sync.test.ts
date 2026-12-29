import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type EinnoteSourceRow, openStore, type Store } from "../../db.js";
import { resolveConflict } from "./conflicts.js";
import { EinGit, runGit } from "./git.js";
import { enqueueKeyed, runSourceSync } from "./sync.js";

// Real git subprocesses exceed the 5s default under full-suite parallelism.
vi.setConfig({ testTimeout: 30_000 });

async function git(cwd: string, args: string[], input?: string) {
  return (await runGit(args, { cwd, input })).toString("utf8").trim();
}

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server) {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function writeSeedFile(seed: string, path: string, content: string) {
  const target = join(seed, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

async function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "einnote-test-"));
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  await git(dir, ["init", "--bare", remote]);
  await git(dir, ["init", seed]);
  await git(seed, ["config", "user.email", "test@example.invalid"]);
  await git(seed, ["config", "user.name", "Test"]);
  for (const [path, content] of Object.entries(files)) writeSeedFile(seed, path, content);
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "initial"]);
  await git(seed, ["push", remote, "HEAD:refs/heads/main"]);
  await git(dir, ["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/main"]);
  return { dir, remote, seed };
}

async function commitRemote(
  f: Awaited<ReturnType<typeof fixture>>,
  files: Record<string, string>,
  message = "remote",
) {
  for (const [path, content] of Object.entries(files)) writeSeedFile(f.seed, path, content);
  await git(f.seed, ["add", "."]);
  await git(f.seed, ["commit", "-m", message]);
  await git(f.seed, ["push", f.remote, "HEAD:main"]);
}

function makeSource(store: Store, sub = "user-1") {
  return store.createEinnoteSource({
    id: randomUUID(),
    sub,
    backend: "github",
    owner: "o",
    repo: "r",
    branch: "main",
  });
}

async function addNote(
  store: Store,
  source: EinnoteSourceRow,
  remote: string,
  path: string,
  content: string,
) {
  const base = await git(".", ["--git-dir", remote, "rev-parse", `HEAD:${path}`]);
  return store.createEinnoteNote({
    id: randomUUID(),
    sub: source.sub,
    sourceId: source.id,
    path,
    mirrorContent: content,
    mirrorRev: 1,
    baseCommitSha: await git(".", ["--git-dir", remote, "rev-parse", "HEAD"]),
    baseBlobSha: base,
    lastRemoteBlobSha: base,
    syncState: "synced",
  });
}

function localGit(remote: string, source: EinnoteSourceRow, dir: string) {
  return new EinGit(join(dir, `cache-${source.id}`), remote, "main", null, 10_000);
}

async function remoteBlob(remote: string, path: string) {
  return git(".", ["--git-dir", remote, "cat-file", "blob", `HEAD:${path}`]);
}

async function conflictedFixture(local = "one local\n", remote = "one remote\n") {
  const f = await fixture({ "a.md": "one\n" });
  const store = openStore(":memory:");
  const source = makeSource(store);
  const note = await addNote(store, source, f.remote, "a.md", "one\n");
  store.updateEinnoteMirror(source.sub, note.id, local, 1);
  await commitRemote(f, { "a.md": remote });
  const service = localGit(f.remote, source, f.dir);
  const result = await runSourceSync(store, source, service, 100_000);
  expect(result.conflicts).toBe(1);
  return { f, store, source, note, service };
}

describe("einnote sync with real git", () => {
  it("does not commit a no-op sync", async () => {
    const f = await fixture({ "a.md": "one\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    await addNote(store, source, f.remote, "a.md", "one\n");
    const service = localGit(f.remote, source, f.dir);
    const before = await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]);
    const result = await runSourceSync(store, source, service, 100_000);
    expect(result.status).toBe("ok");
    expect(result.committed).toBe(0);
    expect(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"])).toBe(before);
    store.close();
  });

  it("commits changes from multiple notes as one commit", async () => {
    const f = await fixture({ "a.md": "one\n", "b.md": "two\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const a = await addNote(store, source, f.remote, "a.md", "one\n");
    const b = await addNote(store, source, f.remote, "b.md", "two\n");
    store.updateEinnoteMirror(source.sub, a.id, "one local\n", 1);
    store.updateEinnoteMirror(source.sub, b.id, "two local\n", 1);
    const before = Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]));
    const result = await runSourceSync(store, source, localGit(f.remote, source, f.dir), 100_000);
    expect(result.status).toBe("ok");
    expect(result.committed).toBe(2);
    expect(await remoteBlob(f.remote, "a.md")).toBe("one local");
    expect(await remoteBlob(f.remote, "b.md")).toBe("two local");
    expect(await git(f.dir, ["--git-dir", f.remote, "log", "-1", "--format=%s"])).toBe(
      "Sync EinNote notes",
    );
    expect(Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]))).toBe(
      before + 1,
    );
    store.close();
  });

  it("pulls remote-only changes into the mirror without committing", async () => {
    const f = await fixture({ "a.md": "one\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const note = await addNote(store, source, f.remote, "a.md", "one\n");
    await commitRemote(f, { "a.md": "one remote\n" });
    const before = Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]));
    const result = await runSourceSync(store, source, localGit(f.remote, source, f.dir), 100_000);
    expect(result.status).toBe("ok");
    expect(result.committed).toBe(0);
    expect(result.pulled).toBe(1);
    expect(store.getEinnoteNote(source.sub, note.id)?.mirrorContent).toBe("one remote\n");
    expect(store.getEinnoteNote(source.sub, note.id)?.syncState).toBe("synced");
    expect(Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]))).toBe(
      before,
    );
    store.close();
  });

  it("recovers without a commit when local and remote converge to identical content", async () => {
    const f = await fixture({ "a.md": "one\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const note = await addNote(store, source, f.remote, "a.md", "one\n");
    store.updateEinnoteMirror(source.sub, note.id, "same result\n", 1);
    await commitRemote(f, { "a.md": "same result\n" });
    const before = Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]));
    const result = await runSourceSync(store, source, localGit(f.remote, source, f.dir), 100_000);
    expect(result.committed).toBe(0);
    expect(result.conflicts).toBe(0);
    expect(store.getEinnoteNote(source.sub, note.id)?.syncState).toBe("synced");
    expect(store.getEinnoteConflict(source.sub, note.id)).toBeUndefined();
    expect(Number(await git(f.dir, ["--git-dir", f.remote, "rev-list", "--count", "HEAD"]))).toBe(
      before,
    );
    store.close();
  });

  it("conflicts only the same-file note and pulls a disjoint remote change", async () => {
    const f = await fixture({ "a.md": "one\n", "b.md": "two\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const a = await addNote(store, source, f.remote, "a.md", "one\n");
    const b = await addNote(store, source, f.remote, "b.md", "two\n");
    store.updateEinnoteMirror(source.sub, a.id, "one local\n", 1);
    await commitRemote(f, { "a.md": "one remote\n", "b.md": "two remote\n" });
    const result = await runSourceSync(store, source, localGit(f.remote, source, f.dir), 100_000);
    expect(result.conflicts).toBe(1);
    expect(result.pulled).toBe(1);
    expect(store.getEinnoteNote(source.sub, a.id)?.syncState).toBe("conflicted");
    expect(store.getEinnoteConflict(source.sub, a.id)?.remoteContent).toBe("one remote\n");
    expect(store.getEinnoteNote(source.sub, b.id)?.mirrorContent).toBe("two remote\n");
    store.close();
  });

  it("re-fetches and re-evaluates after a natural non-fast-forward rejection", async () => {
    const f = await fixture({ "a.md": "one\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const note = await addNote(store, source, f.remote, "a.md", "one\n");
    store.updateEinnoteMirror(source.sub, note.id, "one local\n", 1);
    const service = localGit(f.remote, source, f.dir);
    const originalCommitFiles = service.commitFiles.bind(service);
    let injectRemoteAdvance = true;
    service.commitFiles = async (parent, files, author) => {
      const commit = await originalCommitFiles(parent, files, author);
      if (injectRemoteAdvance) {
        injectRemoteAdvance = false;
        await commitRemote(f, { "unrelated.md": "remote sibling\n" }, "concurrent upstream");
      }
      return commit;
    };

    const result = await runSourceSync(store, source, service, 100_000);
    expect(result.status).toBe("ok");
    expect(result.committed).toBe(1);
    expect(await remoteBlob(f.remote, "a.md")).toBe("one local");
    expect(await remoteBlob(f.remote, "unrelated.md")).toBe("remote sibling");
    const headParent = await git(f.dir, ["--git-dir", f.remote, "rev-parse", "HEAD^"]);
    const siblingCommit = await git(f.dir, [
      "--git-dir",
      f.remote,
      "log",
      "--format=%H %s",
      "--all",
    ]);
    expect(siblingCommit).toContain(headParent);
    expect(siblingCommit).toContain("concurrent upstream");
    store.close();
  });

  it("keeps a mirror edit made during a push as a pending local change", async () => {
    const f = await fixture({ "a.md": "one\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const note = await addNote(store, source, f.remote, "a.md", "one\n");
    store.updateEinnoteMirror(source.sub, note.id, "synced write\n", 1);
    const service = localGit(f.remote, source, f.dir);
    const originalCommitFiles = service.commitFiles.bind(service);
    let editDuringPush = true;
    service.commitFiles = async (parent, files, author) => {
      const commit = await originalCommitFiles(parent, files, author);
      if (editDuringPush) {
        editDuringPush = false;
        store.updateEinnoteMirror(source.sub, note.id, "newer write\n", 2);
      }
      return commit;
    };

    const result = await runSourceSync(store, source, service, 100_000);
    expect(result.committed).toBe(1);
    expect(await remoteBlob(f.remote, "a.md")).toBe("synced write");
    const after = store.getEinnoteNote(source.sub, note.id);
    expect(after?.mirrorContent).toBe("newer write\n");
    expect(after?.syncState).toBe("local_changes");

    const second = await runSourceSync(store, source, service, 100_000);
    expect(second.committed).toBe(1);
    expect(await remoteBlob(f.remote, "a.md")).toBe("newer write");
    store.close();
  });

  it("turns a mirror edit made during a remote pull into a conflict instead of overwriting it", async () => {
    const f = await fixture({ "a.md": "one\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const note = await addNote(store, source, f.remote, "a.md", "one\n");
    await commitRemote(f, { "a.md": "remote version\n" });
    const service = localGit(f.remote, source, f.dir);
    const originalReadBlob = service.readBlob.bind(service);
    let editDuringPull = true;
    service.readBlob = async (sha, maxBytes) => {
      const content = await originalReadBlob(sha, maxBytes);
      if (editDuringPull) {
        editDuringPull = false;
        store.updateEinnoteMirror(source.sub, note.id, "local during pull\n", 1);
      }
      return content;
    };

    const result = await runSourceSync(store, source, service, 100_000);
    expect(result.pulled).toBe(0);
    expect(result.conflicts).toBe(1);
    expect(store.getEinnoteNote(source.sub, note.id)?.mirrorContent).toBe("local during pull\n");
    expect(store.getEinnoteConflict(source.sub, note.id)?.remoteContent).toBe("remote version\n");
    store.close();
  });

  it("marks an upstream-deleted note missing without clearing its mirror", async () => {
    const f = await fixture({ "a.md": "one\n", "keep.md": "keep\n" });
    const store = openStore(":memory:");
    const source = makeSource(store);
    const note = await addNote(store, source, f.remote, "a.md", "one\n");
    await git(f.seed, ["rm", "a.md"]);
    await git(f.seed, ["commit", "-m", "delete note"]);
    await git(f.seed, ["push", f.remote, "HEAD:main"]);
    const result = await runSourceSync(store, source, localGit(f.remote, source, f.dir), 100_000);
    expect(result.missing).toBe(1);
    const after = store.getEinnoteNote(source.sub, note.id);
    expect(after?.syncState).toBe("missing_upstream");
    expect(after?.mirrorContent).toBe("one\n");
    store.close();
  });

  it("resolves a conflict for local by committing the newest mirror on top of upstream", async () => {
    const c = await conflictedFixture("newest local\n", "remote version\n");
    const note = c.store.getEinnoteNote(c.source.sub, c.note.id);
    if (!note) throw new Error("missing note");
    const before = Number(
      await git(c.f.dir, ["--git-dir", c.f.remote, "rev-list", "--count", "HEAD"]),
    );
    const resolved = await resolveConflict(c.store, c.source, note, c.service, 100_000, "local");
    expect(resolved.note.syncState).toBe("synced");
    expect(await remoteBlob(c.f.remote, "a.md")).toBe("newest local");
    expect(
      Number(await git(c.f.dir, ["--git-dir", c.f.remote, "rev-list", "--count", "HEAD"])),
    ).toBe(before + 1);
    expect(c.store.getEinnoteConflict(c.source.sub, c.note.id)).toBeUndefined();
    c.store.close();
  });

  it("resolves a conflict for remote only after the explicit winner choice", async () => {
    const c = await conflictedFixture("local version\n", "remote version\n");
    const note = c.store.getEinnoteNote(c.source.sub, c.note.id);
    if (!note) throw new Error("missing note");
    const before = Number(
      await git(c.f.dir, ["--git-dir", c.f.remote, "rev-list", "--count", "HEAD"]),
    );
    const resolved = await resolveConflict(c.store, c.source, note, c.service, 100_000, "remote");
    expect(resolved.note.mirrorContent).toBe("remote version\n");
    expect(await remoteBlob(c.f.remote, "a.md")).toBe("remote version");
    expect(
      Number(await git(c.f.dir, ["--git-dir", c.f.remote, "rev-list", "--count", "HEAD"])),
    ).toBe(before);
    expect(c.store.getEinnoteConflict(c.source.sub, c.note.id)).toBeUndefined();
    c.store.close();
  });

  it("preserve-both creates a collision-safe copy and keeps the original remote", async () => {
    const c = await conflictedFixture("newest local\n", "one remote\n");
    c.store.updateEinnoteMirror(c.source.sub, c.note.id, "newest local v2\n", 2);
    const note = c.store.getEinnoteNote(c.source.sub, c.note.id);
    if (!note) throw new Error("missing note");
    const resolved = await resolveConflict(c.store, c.source, note, c.service, 100_000, "both");
    expect(resolved.conflictCopyPath).toMatch(/a\.conflict-.*\.md$/);
    expect(c.store.getEinnoteNote(c.source.sub, c.note.id)?.mirrorContent).toBe("one remote\n");
    expect(await remoteBlob(c.f.remote, "a.md")).toBe("one remote");
    if (!resolved.conflictCopyPath) throw new Error("missing conflict copy path");
    expect(await remoteBlob(c.f.remote, resolved.conflictCopyPath)).toBe("newest local v2");
    c.store.close();
  });

  it("does not follow git redirects when followRedirects is disabled", async () => {
    let targetHits = 0;
    const target = createServer((_req, res) => {
      targetHits += 1;
      res.statusCode = 404;
      res.end();
    });
    let base = "";
    const redirector = createServer((req, res) => {
      res.writeHead(302, { location: `${base.replace(/\/$/, "")}${req.url ?? ""}` });
      res.end();
    });
    const redirectPort = await listen(redirector);
    const targetPort = await listen(target);
    base = `http://127.0.0.1:${redirectPort}`;
    const targetBase = `http://127.0.0.1:${targetPort}`;
    redirector.removeAllListeners("request");
    redirector.on("request", (req, res) => {
      res.writeHead(302, { location: `${targetBase}${req.url ?? ""}` });
      res.end();
    });
    try {
      const authFor = (followRedirects: boolean) => ({
        webUrl: base,
        token: "secret-token",
        followRedirects,
      });
      await expect(
        new EinGit(
          join(mkdtempSync(join(tmpdir(), "einnote-redirect-cache-")), "work"),
          `${base}/o/r.git`,
          "main",
          authFor(false),
          3000,
        ).prepare(),
      ).rejects.toThrow();
      expect(targetHits).toBe(0);
      await expect(
        new EinGit(
          join(mkdtempSync(join(tmpdir(), "einnote-redirect-cache-")), "work"),
          `${base}/o/r.git`,
          "main",
          authFor(true),
          3000,
        ).prepare(),
      ).rejects.toThrow();
      expect(targetHits).toBeGreaterThan(0);
    } finally {
      await Promise.all([closeServer(redirector), closeServer(target)]);
    }
  });
});

describe("enqueueKeyed", () => {
  it("coalesces concurrent triggers for one key into a single follow-up run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const work = async () => {
      calls += 1;
      await gate;
    };
    const first = enqueueKeyed("test-lane", work);
    const second = enqueueKeyed("test-lane", work);
    const third = enqueueKeyed("test-lane", work);
    release();
    await Promise.all([first, second, third]);
    expect(calls).toBe(2);
  });
});

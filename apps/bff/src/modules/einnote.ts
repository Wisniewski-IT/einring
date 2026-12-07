import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AppContext } from "../app.js";
import type { EinnoteNoteRow, EinnoteSourceRow } from "../db.js";
import { connectorCred, connectorGet } from "./connectors.js";
import { resolveConflict } from "./einnote/conflicts.js";
import { EinGit } from "./einnote/git.js";
import { enqueueKeyed, runSourceSync } from "./einnote/sync.js";
import { apiBase } from "./github.js";
import type { BffModule } from "./types.js";

const ownerSchema = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/);
const repoSchema = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);

function validBranchCharacters(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 32 || cp === 127 || "~^?*[]:\\".includes(ch)) return false;
  }
  return true;
}

function validBranchName(value: string): boolean {
  if (!validBranchCharacters(value)) return false;
  if (
    value.includes("..") ||
    value.includes("@{") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("//") ||
    value === "@"
  )
    return false;
  return value.split("/").every((part) => part !== "" && !part.startsWith("."));
}

const branchSchema = z.string().min(1).max(200).refine(validBranchName);

function validMarkdownPath(path: string): boolean {
  if (!/\.md$/i.test(path)) return false;
  if (path.length > 1000) return false;
  for (const ch of path) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 32 || cp === 127 || ch === ":" || ch === "\\") return false;
  }
  if (path.startsWith("/") || path.endsWith("/")) return false;
  const parts = path.split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

const templateSchema = z.array(
  z.object({
    owner: ownerSchema,
    repo: repoSchema,
    branch: branchSchema,
    paths: z.array(z.string().min(1).max(1000).refine(validMarkdownPath)).max(200).default([]),
    label: z.string().max(120).optional(),
  }),
);

const configSchema = z.object({
  TEMPLATES: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") return undefined;
      try {
        const parsed = templateSchema.safeParse(JSON.parse(value));
        if (!parsed.success) {
          ctx.addIssue({
            code: "custom",
            message: "must be a JSON array of source/file templates",
          });
          return z.NEVER;
        }
        return parsed.data;
      } catch {
        ctx.addIssue({ code: "custom", message: "must be valid JSON" });
        return z.NEVER;
      }
    }),
  MAX_NOTE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(10 * 1024 * 1024)
    .default(1024 * 1024),
  GIT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
});
type EinnoteConfig = z.infer<typeof configSchema>;

const sourceCreateSchema = z.object({
  owner: ownerSchema,
  repo: repoSchema,
  branch: branchSchema,
  paths: z.array(z.string()).max(200).optional(),
});
const contentSchema = z.object({ content: z.string(), mirrorRev: z.number().int().min(1) });
const resolveSchema = z.object({ resolution: z.enum(["local", "remote", "both"]) });
const pathSchema = z.string().min(1).max(1000);

function apiSource(row: EinnoteSourceRow) {
  return {
    id: row.id,
    backend: row.backend,
    owner: row.owner,
    repo: row.repo,
    branch: row.branch,
    lastSyncAt: row.lastSyncAt,
    lastSyncError: row.lastSyncError,
    lastCommitSha: row.lastCommitSha,
  };
}

function apiNote(row: EinnoteNoteRow, conflicted = false) {
  return {
    id: row.id,
    sourceId: row.sourceId,
    path: row.path,
    mirrorContent: row.mirrorContent,
    mirrorRev: row.mirrorRev,
    mirrorUpdatedAt: row.mirrorUpdatedAt,
    syncState: row.syncState,
    conflicted,
  };
}

function decodeUtf8(buf: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(buf);
}

interface GitHubRepoRaw {
  name?: string;
  full_name?: string;
  private?: boolean;
  default_branch?: string;
  owner?: { login?: string };
}

interface GitHubBranchRaw {
  name?: string;
}

function githubUsable(ctx: AppContext): boolean {
  return ctx.modules.some(({ module }) => module.id === "github");
}

function gitFor(ctx: AppContext, source: EinnoteSourceRow, config: EinnoteConfig): EinGit | null {
  if (!githubUsable(ctx)) return null;
  const cred = connectorCred(ctx, source.sub, "github");
  if (!cred) return null;
  return new EinGit(
    join(ctx.config.DATA_DIR, "einnote", "git", source.id),
    EinGit.repoUrl(cred.url, source.owner, source.repo),
    source.branch,
    { webUrl: cred.url, token: cred.secret },
    config.GIT_TIMEOUT_MS,
  );
}

async function registerPath(
  git: EinGit,
  store: AppContext["store"],
  sub: string,
  source: EinnoteSourceRow,
  path: string,
  maxBytes: number,
): Promise<{ note?: EinnoteNoteRow; error?: string }> {
  if (!validMarkdownPath(path)) return { error: "invalid path" };
  if (store.getEinnoteNoteByPath(sub, source.id, path)) return { error: "already registered" };
  const sha = await git.blobSha(path);
  if (!sha) return { error: "not found" };
  try {
    const content = decodeUtf8(await git.readBlob(sha, maxBytes));
    const head = await git.upstreamHead();
    const note = store.createEinnoteNote({
      id: randomUUID(),
      sub,
      sourceId: source.id,
      path,
      mirrorContent: content,
      mirrorRev: 1,
      baseCommitSha: head,
      baseBlobSha: sha,
      lastRemoteBlobSha: sha,
      syncState: "synced",
    });
    return { note };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "invalid note" };
  }
}

export const einnoteModule: BffModule<EinnoteConfig> = {
  id: "einnote",
  version: "0.1.0",
  requires: ["github"],
  configSchema,

  register(api, ctx, config) {
    const store = ctx.store;
    const templates = config.TEMPLATES ?? [];

    const githubApi = <T>(cred: { url: string; secret: string }, path: string) =>
      connectorGet<T>(ctx.fetchImpl ?? fetch, apiBase(cred.url), path, {
        Authorization: `Bearer ${cred.secret}`,
        "X-GitHub-Api-Version": "2022-11-28",
      });

    const connectionFor = (sub: string) =>
      githubUsable(ctx) ? connectorCred(ctx, sub, "github") : null;

    api.get("/repos", async (req, reply) => {
      const cred = connectionFor(req.user.sub);
      if (!cred) return reply.code(424).send({ error: "github not connected" });
      const repos: {
        owner: string;
        name: string;
        fullName: string;
        defaultBranch: string;
        private: boolean;
      }[] = [];
      let truncated = false;
      try {
        for (let page = 1; page <= 3; page += 1) {
          const res = await githubApi<GitHubRepoRaw[]>(
            cred,
            `/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=${page}`,
          );
          if (!res.body) return reply.code(502).send({ error: "github unavailable" });
          for (const r of res.body) {
            if (!r.name || !r.owner?.login) continue;
            repos.push({
              owner: r.owner.login,
              name: r.name,
              fullName: r.full_name ?? `${r.owner.login}/${r.name}`,
              defaultBranch: r.default_branch ?? "main",
              private: r.private === true,
            });
          }
          if (res.body.length < 100) break;
          if (page === 3) truncated = true;
        }
      } catch {
        return reply.code(502).send({ error: "github unavailable" });
      }
      return { repos, truncated };
    });

    api.get("/repos/:owner/:repo/branches", async (req, reply) => {
      const params = z.object({ owner: ownerSchema, repo: repoSchema }).safeParse(req.params);
      if (!params.success) return reply.code(400).send({ error: "invalid repository" });
      const cred = connectionFor(req.user.sub);
      if (!cred) return reply.code(424).send({ error: "github not connected" });
      const { owner, repo } = params.data;
      const branches: string[] = [];
      let truncated = false;
      try {
        for (let page = 1; page <= 3; page += 1) {
          const res = await githubApi<GitHubBranchRaw[]>(
            cred,
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100&page=${page}`,
          );
          if (!res.body) return reply.code(502).send({ error: "repository unavailable" });
          for (const b of res.body) {
            if (b.name && validBranchName(b.name) && b.name.length <= 200) branches.push(b.name);
          }
          if (res.body.length < 100) break;
          if (page === 3) truncated = true;
        }
      } catch {
        return reply.code(502).send({ error: "repository unavailable" });
      }
      return { branches, truncated };
    });

    api.get("/sources", async (req) => ({
      sources: store.listEinnoteSources(req.user.sub).map(apiSource),
      templates,
    }));

    api.post("/sources", async (req, reply) => {
      const parsed = sourceCreateSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid source" });
      const input = parsed.data;
      const existing = store
        .listEinnoteSources(req.user.sub)
        .find((s) => s.owner === input.owner && s.repo === input.repo && s.branch === input.branch);
      if (existing)
        return reply.code(409).send({ error: "source exists", source: apiSource(existing) });
      const source = store.createEinnoteSource({
        id: randomUUID(),
        sub: req.user.sub,
        backend: "github",
        owner: input.owner,
        repo: input.repo,
        branch: input.branch,
      });
      const git = gitFor(ctx, source, config);
      if (!git) {
        store.deleteEinnoteSource(req.user.sub, source.id);
        return reply.code(424).send({ error: "github not connected" });
      }
      try {
        await git.prepare();
      } catch {
        store.deleteEinnoteSource(req.user.sub, source.id);
        await git.removeCache();
        return reply.code(502).send({ error: "repository unavailable" });
      }
      const notes: EinnoteNoteRow[] = [];
      const invalidPaths: { path: string; error: string }[] = [];
      for (const path of input.paths ?? []) {
        const r = await registerPath(git, store, req.user.sub, source, path, config.MAX_NOTE_BYTES);
        if (r.note) notes.push(r.note);
        else invalidPaths.push({ path, error: r.error ?? "invalid" });
      }
      return reply
        .code(201)
        .send({ source: apiSource(source), notes: notes.map((n) => apiNote(n)), invalidPaths });
    });

    api.post("/templates/:index/adopt", async (req, reply) => {
      const index = Number((req.params as { index: string }).index);
      const template = templates[index];
      if (!template) return reply.code(404).send({ error: "template not found" });
      let source = store
        .listEinnoteSources(req.user.sub)
        .find(
          (s) =>
            s.owner === template.owner && s.repo === template.repo && s.branch === template.branch,
        );
      let createdSource = false;
      if (!source) {
        source = store.createEinnoteSource({
          id: randomUUID(),
          sub: req.user.sub,
          backend: "github",
          owner: template.owner,
          repo: template.repo,
          branch: template.branch,
        });
        createdSource = true;
      }
      const git = gitFor(ctx, source, config);
      if (!git) {
        if (createdSource) store.deleteEinnoteSource(req.user.sub, source.id);
        return reply.code(424).send({ error: "github not connected" });
      }
      try {
        await git.prepare();
      } catch {
        if (createdSource) store.deleteEinnoteSource(req.user.sub, source.id);
        await git.removeCache();
        return reply.code(502).send({ error: "repository unavailable" });
      }
      const notes: EinnoteNoteRow[] = [];
      const invalidPaths: { path: string; error: string }[] = [];
      for (const path of template.paths) {
        const r = await registerPath(git, store, req.user.sub, source, path, config.MAX_NOTE_BYTES);
        if (r.note) notes.push(r.note);
        else if (r.error !== "already registered")
          invalidPaths.push({ path, error: r.error ?? "invalid" });
      }
      return { source: apiSource(source), notes: notes.map((n) => apiNote(n)), invalidPaths };
    });

    api.delete("/sources/:id", async (req, reply) => {
      const source = store.getEinnoteSource(req.user.sub, (req.params as { id: string }).id);
      if (!source) return reply.code(404).send({ error: "source not found" });
      store.deleteEinnoteSource(req.user.sub, source.id);
      rmSync(join(ctx.config.DATA_DIR, "einnote", "git", source.id), {
        recursive: true,
        force: true,
      });
      return { ok: true };
    });

    api.get("/sources/:id/tree", async (req, reply) => {
      const source = store.getEinnoteSource(req.user.sub, (req.params as { id: string }).id);
      if (!source) return reply.code(404).send({ error: "source not found" });
      const path = String((req.query as { path?: string }).path ?? "");
      if (
        path &&
        ([...path].some((ch) => ch.charCodeAt(0) < 32) ||
          path.includes("\\") ||
          path.includes(":") ||
          path.includes(".."))
      )
        return reply.code(400).send({ error: "invalid path" });
      const git = gitFor(ctx, source, config);
      if (!git) return reply.code(424).send({ error: "github not connected" });
      await git.prepare();
      const entries = (await git.listTree(path))
        .filter((e) => e.type === "tree" || /\.md$/i.test(e.path))
        .slice(0, 1001)
        .map((e) => ({ type: e.type, path: e.path }));
      return { entries: entries.slice(0, 1000), truncated: entries.length > 1000 };
    });

    api.post("/sources/:id/notes", async (req, reply) => {
      const source = store.getEinnoteSource(req.user.sub, (req.params as { id: string }).id);
      if (!source) return reply.code(404).send({ error: "source not found" });
      const parsed = z.object({ path: pathSchema }).safeParse(req.body);
      if (!parsed.success || !validMarkdownPath(parsed.data.path)) {
        return reply.code(400).send({ error: "invalid path" });
      }
      const git = gitFor(ctx, source, config);
      if (!git) return reply.code(424).send({ error: "github not connected" });
      await git.prepare();
      const r = await registerPath(
        git,
        store,
        req.user.sub,
        source,
        parsed.data.path,
        config.MAX_NOTE_BYTES,
      );
      if (!r.note)
        return reply.code(r.error === "already registered" ? 409 : 422).send({ error: r.error });
      return reply.code(201).send({ note: apiNote(r.note) });
    });

    api.get("/notes", async (req) => ({
      notes: store
        .listEinnoteNotes(req.user.sub)
        .map((n) => apiNote(n, store.getEinnoteConflict(req.user.sub, n.id) !== undefined)),
    }));

    api.get("/notes/:id", async (req, reply) => {
      const note = store.getEinnoteNote(req.user.sub, (req.params as { id: string }).id);
      if (!note) return reply.code(404).send({ error: "note not found" });
      const conflict = store.getEinnoteConflict(req.user.sub, note.id);
      return {
        note: apiNote(note, conflict !== undefined),
        conflict: conflict
          ? {
              baseBlobSha: conflict.baseBlobSha,
              remoteBlobSha: conflict.remoteBlobSha,
              remoteContent: conflict.remoteContent,
              detectedAt: conflict.detectedAt,
            }
          : null,
      };
    });

    api.put(
      "/notes/:id/content",
      { bodyLimit: config.MAX_NOTE_BYTES + 100_000 },
      async (req, reply) => {
        const id = (req.params as { id: string }).id;
        return enqueueKeyed(`einnote-note:${req.user.sub}:${id}`, async () => {
          const note = store.getEinnoteNote(req.user.sub, id);
          if (!note) return reply.code(404).send({ error: "note not found" });
          const parsed = contentSchema.safeParse(req.body);
          if (!parsed.success) return reply.code(400).send({ error: "invalid content" });
          if (Buffer.byteLength(parsed.data.content, "utf8") > config.MAX_NOTE_BYTES) {
            return reply.code(422).send({ error: "note too large" });
          }
          if (note.syncState === "missing_upstream")
            return reply.code(409).send({ error: "note missing upstream" });
          const updated = store.updateEinnoteMirror(
            req.user.sub,
            note.id,
            parsed.data.content,
            parsed.data.mirrorRev,
          );
          if (!updated)
            return reply.code(409).send({ error: "stale mirror revision", note: apiNote(note) });
          return {
            note: apiNote(updated, store.getEinnoteConflict(req.user.sub, note.id) !== undefined),
          };
        });
      },
    );

    api.delete("/notes/:id", async (req, reply) => {
      if (!store.deleteEinnoteNote(req.user.sub, (req.params as { id: string }).id)) {
        return reply.code(404).send({ error: "note not found" });
      }
      return { ok: true };
    });

    const syncSource = async (sub: string, source: EinnoteSourceRow) => {
      const git = gitFor(ctx, source, config);
      if (!git) {
        return {
          status: "error" as const,
          committed: 0,
          pulled: 0,
          conflicts: 0,
          missing: 0,
          errors: ["github not connected"],
        };
      }
      return enqueueKeyed(`${sub}:${source.id}`, () =>
        runSourceSync(store, source, git, config.MAX_NOTE_BYTES),
      );
    };

    api.post("/sync", async (req) => {
      const results = [] as unknown[];
      for (const source of store.listEinnoteSources(req.user.sub)) {
        results.push({ sourceId: source.id, result: await syncSource(req.user.sub, source) });
      }
      return { results };
    });

    api.post("/sources/:id/sync", async (req, reply) => {
      const source = store.getEinnoteSource(req.user.sub, (req.params as { id: string }).id);
      if (!source) return reply.code(404).send({ error: "source not found" });
      return { result: await syncSource(req.user.sub, source) };
    });

    api.post("/notes/:id/conflict/resolve", async (req, reply) => {
      const note = store.getEinnoteNote(req.user.sub, (req.params as { id: string }).id);
      if (!note) return reply.code(404).send({ error: "note not found" });
      const parsed = resolveSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid resolution" });
      if (!store.getEinnoteConflict(req.user.sub, note.id))
        return reply.code(409).send({ error: "no open conflict" });
      const source = store.getEinnoteSource(req.user.sub, note.sourceId);
      if (!source) return reply.code(404).send({ error: "source not found" });
      const git = gitFor(ctx, source, config);
      if (!git) return reply.code(424).send({ error: "github not connected" });
      try {
        const resolved = await enqueueKeyed(`einnote-note:${req.user.sub}:${note.id}`, () =>
          enqueueKeyed(`${req.user.sub}:${source.id}`, () =>
            resolveConflict(
              store,
              source,
              note,
              git,
              config.MAX_NOTE_BYTES,
              parsed.data.resolution,
            ),
          ),
        );
        return { note: apiNote(resolved.note), conflictCopyPath: resolved.conflictCopyPath };
      } catch (err) {
        return reply
          .code(502)
          .send({ error: err instanceof Error ? err.message : "resolution failed" });
      }
    });
  },
};

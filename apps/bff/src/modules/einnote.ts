import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AppContext } from "../app.js";
import type { EinnoteNoteRow, EinnoteSourceRow } from "../db.js";
import { connectorCred, connectorGet, normalizeBase } from "./connectors.js";
import { validBranchName } from "./git-branch.js";
import { branchByName, projectByPath, validGitLabProjectPath } from "./gitlab.js";
import { resolveConflict } from "./einnote/conflicts.js";
import { EinGit } from "./einnote/git.js";
import { enqueueKeyed, runSourceSync } from "./einnote/sync.js";
import {
  DEFAULT_TTS_VOICES,
  PiperTtsProvider,
  TtsError,
  TtsService,
  type TtsVoiceConfig,
} from "./einnote/tts.js";
import { apiBase } from "./github.js";
import type { BffModule } from "./types.js";

const ownerSchema = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/);
const repoSchema = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);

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

const templatePathsSchema = z
  .array(z.string().min(1).max(1000).refine(validMarkdownPath))
  .max(200)
  .default([]);
const githubTemplateSchema = z.object({
  backend: z.literal("github").optional(),
  owner: ownerSchema,
  repo: repoSchema,
  branch: branchSchema,
  paths: templatePathsSchema,
  label: z.string().max(120).optional(),
});
const gitlabTemplateSchema = z.object({
  backend: z.literal("gitlab"),
  projectPath: z.string().max(1000).refine(validGitLabProjectPath),
  branch: branchSchema,
  paths: templatePathsSchema,
  label: z.string().max(120).optional(),
});
const templateSchema = z.array(z.union([githubTemplateSchema, gitlabTemplateSchema]));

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
  /**
   * JSON array of TTS voices: {id, language, label, quality, url, sha256, jsonSha256?}.
   * `url` is the .onnx URL; the piper config is fetched from `<url>.json`.
   * Unset = the built-in default catalog covering de/en/fr/ru (FR-009).
   */
  TTS_VOICES: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") return undefined;
      const entry = z.object({
        id: z.string().regex(/^[a-z0-9-]{1,64}$/),
        language: z.string().regex(/^[a-z]{2,3}(-[a-zA-Z0-9]{2,8})?$/),
        label: z.string().min(1).max(80),
        quality: z.string().min(1).max(20),
        url: z.url().refine((u) => u.endsWith(".onnx"), "must be the .onnx URL"),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        jsonSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      });
      try {
        const parsed = z.array(entry).min(1).max(100).safeParse(JSON.parse(value));
        if (!parsed.success) {
          ctx.addIssue({ code: "custom", message: "must be a JSON array of TTS voice entries" });
          return z.NEVER;
        }
        const ids = new Set<string>();
        for (const v of parsed.data) {
          if (ids.has(v.id)) {
            ctx.addIssue({ code: "custom", message: `duplicate voice id "${v.id}"` });
            return z.NEVER;
          }
          ids.add(v.id);
        }
        return parsed.data as TtsVoiceConfig[];
      } catch {
        ctx.addIssue({ code: "custom", message: "must be valid JSON" });
        return z.NEVER;
      }
    }),
  TTS_MAX_CHARS: z.coerce.number().int().min(100).max(20_000).default(2000),
  TTS_CACHE_MB: z.coerce
    .number()
    .int()
    .min(16)
    .max(64 * 1024)
    .default(512),
  TTS_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  TTS_QUEUE: z.coerce.number().int().min(0).max(64).default(8),
  TTS_TIMEOUT_MS: z.coerce.number().int().min(5000).max(600_000).default(60_000),
});
type EinnoteConfig = z.infer<typeof configSchema>;

const sourcePathsSchema = z.array(z.string()).max(200).optional();
const githubSourceCreateSchema = z.object({
  backend: z.literal("github").optional(),
  owner: ownerSchema,
  repo: repoSchema,
  branch: branchSchema,
  paths: sourcePathsSchema,
});
const gitlabSourceCreateSchema = z.object({
  backend: z.literal("gitlab"),
  projectPath: z.string().max(1000).refine(validGitLabProjectPath),
  branch: branchSchema,
  paths: sourcePathsSchema,
});
const sourceCreateSchema = z.union([githubSourceCreateSchema, gitlabSourceCreateSchema]);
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
    instanceUrl: row.instanceUrl ?? null,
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
    ttsLanguage: row.ttsLanguage ?? null,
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

type NoteBackend = "github" | "gitlab";

function noteBackend(value: string): NoteBackend {
  return value === "gitlab" ? "gitlab" : "github";
}

function backendUsable(ctx: AppContext, backend: NoteBackend): boolean {
  return ctx.modules.some(({ module }) => module.id === backend);
}

function connectionFor(ctx: AppContext, sub: string, backend: NoteBackend) {
  return backendUsable(ctx, backend) ? connectorCred(ctx, sub, backend) : null;
}

function sourceProjectPath(source: Pick<EinnoteSourceRow, "owner" | "repo">): string {
  return `${source.owner}/${source.repo}`;
}

type GitLabValidation =
  | {
      ok: true;
      owner: string;
      repo: string;
      externalId: string;
      instanceUrl: string;
    }
  | { ok: false; status: number; error: string };

async function validateGitLabSource(
  ctx: AppContext,
  sub: string,
  projectPath: string,
  branch: string,
): Promise<GitLabValidation> {
  const cred = connectionFor(ctx, sub, "gitlab");
  if (!cred) return { ok: false, status: 424, error: "gitlab not connected" };
  const found = await projectByPath(ctx, cred, projectPath);
  if ("rejected" in found) {
    return { ok: false, status: 401, error: "gitlab rejected the token" };
  }
  if ("failed" in found) {
    return found.failed === 404
      ? { ok: false, status: 404, error: "project not found" }
      : { ok: false, status: 502, error: "gitlab unavailable" };
  }
  const branchResult = await branchByName(ctx, cred, found.project.id, branch);
  if ("rejected" in branchResult) {
    return { ok: false, status: 401, error: "gitlab rejected the token" };
  }
  if ("failed" in branchResult) {
    return branchResult.failed === 404
      ? { ok: false, status: 422, error: "branch not pushable" }
      : { ok: false, status: 502, error: "gitlab unavailable" };
  }
  if (branchResult.branch.name !== branch || !branchResult.branch.canPush) {
    return { ok: false, status: 422, error: "branch not pushable" };
  }
  const fullPath = found.project.pathWithNamespace;
  const cut = fullPath.lastIndexOf("/");
  if (cut < 1) return { ok: false, status: 502, error: "gitlab unavailable" };
  return {
    ok: true,
    owner: fullPath.slice(0, cut),
    repo: fullPath.slice(cut + 1),
    externalId: String(found.project.id),
    instanceUrl: normalizeBase(cred.url),
  };
}

async function gitFor(
  ctx: AppContext,
  source: EinnoteSourceRow,
  config: EinnoteConfig,
): Promise<EinGit | null> {
  const backend = noteBackend(source.backend);
  const cred = connectionFor(ctx, source.sub, backend);
  if (!cred) return null;
  if (backend === "gitlab") {
    if (!source.instanceUrl || normalizeBase(cred.url) !== normalizeBase(source.instanceUrl)) {
      return null;
    }
    if (!source.externalId) return null;
    const found = await projectByPath(ctx, cred, sourceProjectPath(source));
    if (!("project" in found)) return null;
    if (
      String(found.project.id) !== source.externalId ||
      found.project.pathWithNamespace !== sourceProjectPath(source)
    ) {
      return null;
    }
    return new EinGit(
      join(ctx.config.DATA_DIR, "einnote", "git", source.id),
      EinGit.repoUrl(cred.url, source.owner, source.repo, { preserveInstancePath: true }),
      source.branch,
      { webUrl: cred.url, token: cred.secret, followRedirects: false },
      config.GIT_TIMEOUT_MS,
    );
  }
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
  version: "0.3.0",
  configSchema,

  register(api, ctx, config) {
    const store = ctx.store;
    const templates = config.TEMPLATES ?? [];

    const githubApi = <T>(cred: { url: string; secret: string }, path: string) =>
      connectorGet<T>(ctx.fetchImpl ?? fetch, apiBase(cred.url), path, {
        Authorization: `Bearer ${cred.secret}`,
        "X-GitHub-Api-Version": "2022-11-28",
      });



    // --- Read-aloud (TTS, spec: einnote-tts) ---
    const ttsDir = join(ctx.config.DATA_DIR, "einnote", "tts");
    const tts = new TtsService(
      {
        voices: config.TTS_VOICES ?? DEFAULT_TTS_VOICES,
        maxChars: config.TTS_MAX_CHARS,
        cacheMb: config.TTS_CACHE_MB,
        concurrency: config.TTS_CONCURRENCY,
        queue: config.TTS_QUEUE,
        timeoutMs: config.TTS_TIMEOUT_MS,
      },
      new PiperTtsProvider(join(ttsDir, "voices"), config.TTS_TIMEOUT_MS),
      join(ttsDir, "cache"),
    );

    type TtsReply = { code: (n: number) => { send: (b: unknown) => unknown } };
    const ttsErrorReply = (err: unknown, reply: TtsReply) => {
      if (err instanceof TtsError) {
        const status =
          err.code === "unknown_voice"
            ? 404
            : err.code === "empty" || err.code === "too_long"
              ? 422
              : err.code === "unavailable" || err.code === "queue_full"
                ? 503
                : 502;
        return reply.code(status).send({ error: err.code });
      }
      return reply.code(502).send({ error: "generation_failed" });
    };

    api.get("/tts/voices", async () => ({ voices: tts.voices() }));

    api.post("/tts/synthesize", async (req, reply) => {
      const parsed = z
        .object({
          text: z
            .string()
            .min(1)
            .max(config.TTS_MAX_CHARS * 4),
          voice: z.string().regex(/^[a-z0-9-]{1,64}$/),
        })
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid request" });
      try {
        const result = await tts.synthesize(parsed.data.text, parsed.data.voice);
        return reply
          .header("content-type", result.contentType)
          .header("cache-control", "private, max-age=3600")
          .send(result.audio);
      } catch (err) {
        return ttsErrorReply(err, reply);
      }
    });

    const languageSchema = z
      .string()
      .regex(/^[a-z]{2,3}(-[a-zA-Z0-9]{2,8})?$/, "invalid language")
      .nullable();

    api.put("/notes/:id/tts-language", async (req, reply) => {
      const note = store.getEinnoteNote(req.user.sub, (req.params as { id: string }).id);
      if (!note) return reply.code(404).send({ error: "note not found" });
      const parsed = z.object({ language: languageSchema }).safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid language" });
      const updated = store.setEinnoteTtsLanguage(req.user.sub, note.id, parsed.data.language);
      return { note: apiNote(updated ?? note) };
    });

    interface TtsPrefs {
      voices: Record<string, string>;
    }
    const readTtsPrefs = (sub: string): TtsPrefs => {
      const raw = store.getModuleSettings(sub, "einnote-tts");
      if (!raw) return { voices: {} };
      try {
        const parsed = JSON.parse(raw) as { voices?: Record<string, string> };
        const voices: Record<string, string> = {};
        for (const [lang, voiceId] of Object.entries(parsed.voices ?? {})) {
          if (typeof voiceId === "string" && tts.findVoice(voiceId)) voices[lang] = voiceId;
        }
        return { voices };
      } catch {
        return { voices: {} };
      }
    };

    api.get("/tts/preferences", async (req) => readTtsPrefs(req.user.sub));

    api.put("/tts/preferences", async (req, reply) => {
      const parsed = z
        .object({
          voices: z.record(
            z.string().regex(/^[a-z]{2,3}(-[a-zA-Z0-9]{2,8})?$/),
            z.string().regex(/^[a-z0-9-]{1,64}$/),
          ),
        })
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid preferences" });
      for (const voiceId of Object.values(parsed.data.voices)) {
        if (!tts.findVoice(voiceId)) return reply.code(422).send({ error: "unknown_voice" });
      }
      const prefs: TtsPrefs = { voices: parsed.data.voices };
      store.saveModuleSettings(req.user.sub, "einnote-tts", JSON.stringify(prefs));
      return prefs;
    });

    api.get("/repos", async (req, reply) => {
      const cred = connectionFor(ctx, req.user.sub, "github");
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
      const cred = connectionFor(ctx, req.user.sub, "github");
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
      let backend: NoteBackend = "github";
      let owner: string;
      let repo: string;
      let externalId: string | undefined;
      let instanceUrl: string | undefined;
      if (input.backend === "gitlab") {
        backend = "gitlab";
        const validated = await validateGitLabSource(
          ctx,
          req.user.sub,
          input.projectPath,
          input.branch,
        );
        if (!validated.ok) return reply.code(validated.status).send({ error: validated.error });
        owner = validated.owner;
        repo = validated.repo;
        externalId = validated.externalId;
        instanceUrl = validated.instanceUrl;
      } else {
        owner = input.owner;
        repo = input.repo;
      }
      const existing = store
        .listEinnoteSources(req.user.sub)
        .find(
          (s) =>
            s.backend === backend &&
            s.owner === owner &&
            s.repo === repo &&
            s.branch === input.branch,
        );
      if (existing)
        return reply.code(409).send({ error: "source exists", source: apiSource(existing) });
      const source = store.createEinnoteSource({
        id: randomUUID(),
        sub: req.user.sub,
        backend,
        owner,
        repo,
        branch: input.branch,
        externalId,
        instanceUrl,
      });
      const git = await gitFor(ctx, source, config);
      if (!git) {
        store.deleteEinnoteSource(req.user.sub, source.id);
        return reply.code(424).send({ error: `${backend} not connected` });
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
      let backend: NoteBackend = "github";
      let owner: string;
      let repo: string;
      let externalId: string | undefined;
      let instanceUrl: string | undefined;
      if (template.backend === "gitlab") {
        backend = "gitlab";
        const validated = await validateGitLabSource(
          ctx,
          req.user.sub,
          template.projectPath,
          template.branch,
        );
        if (!validated.ok) return reply.code(validated.status).send({ error: validated.error });
        owner = validated.owner;
        repo = validated.repo;
        externalId = validated.externalId;
        instanceUrl = validated.instanceUrl;
      } else {
        owner = template.owner;
        repo = template.repo;
      }
      let source = store
        .listEinnoteSources(req.user.sub)
        .find(
          (s) =>
            s.backend === backend &&
            s.owner === owner &&
            s.repo === repo &&
            s.branch === template.branch,
        );
      if (
        source &&
        backend === "gitlab" &&
        normalizeBase(source.instanceUrl ?? "") !== instanceUrl
      ) {
        return reply.code(409).send({ error: "source exists", source: apiSource(source) });
      }
      let createdSource = false;
      if (!source) {
        source = store.createEinnoteSource({
          id: randomUUID(),
          sub: req.user.sub,
          backend,
          owner,
          repo,
          branch: template.branch,
          externalId,
          instanceUrl,
        });
        createdSource = true;
      }
      const git = await gitFor(ctx, source, config);
      if (!git) {
        if (createdSource) store.deleteEinnoteSource(req.user.sub, source.id);
        return reply.code(424).send({ error: `${backend} not connected` });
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
      const git = await gitFor(ctx, source, config);
      if (!git) {
        return reply.code(424).send({ error: `${noteBackend(source.backend)} not connected` });
      }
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
      const git = await gitFor(ctx, source, config);
      if (!git) {
        return reply.code(424).send({ error: `${noteBackend(source.backend)} not connected` });
      }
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
      const git = await gitFor(ctx, source, config);
      if (!git) {
        return {
          status: "error" as const,
          committed: 0,
          pulled: 0,
          conflicts: 0,
          missing: 0,
          errors: [`${noteBackend(source.backend)} not connected`],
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
      const git = await gitFor(ctx, source, config);
      if (!git) {
        return reply.code(424).send({ error: `${noteBackend(source.backend)} not connected` });
      }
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

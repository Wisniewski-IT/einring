import { z } from "zod";
import type { AppContext } from "../app.js";
import type { Fetch } from "../nextcloud/client.js";
import {
  apiKeySecret,
  type ConnectorOptions,
  connectorCred,
  connectorGet,
  normalizeBase,
  registerConnectorRoutes,
} from "./connectors.js";
import { validBranchName } from "./git-branch.js";
import type { BffModule, ChatTool } from "./types.js";

const configSchema = z.object({
  /** Default instance URL for the deployment (e.g. the company GitLab); the form may override it. */
  URL: z.url().optional(),
});
type GitLabConfig = z.infer<typeof configSchema>;

export interface GitLabTodo {
  id: number;
  project: string | null;
  author: string | null;
  /** action_name verbatim: assigned, mentioned, approval_required, build_failed, … */
  action: string;
  /** MergeRequest, Issue, Commit, Epic, DesignManagement::Design, … */
  targetType: string;
  title: string;
  /** Full upstream URL to the target — the "open" link. */
  url: string | null;
  createdAt: string;
}

export interface GitLabProject {
  id: number;
  path: string;
  pathWithNamespace: string;
  name: string;
  nameWithNamespace: string;
  defaultBranch: string;
  webUrl: string;
  httpUrlToRepo: string;
}

export interface GitLabBranch {
  name: string;
  canPush: boolean;
  default: boolean;
}

interface GitLabTodoRaw {
  id: number;
  project?: { name?: string; name_with_namespace?: string } | null;
  author?: { name?: string; username?: string } | null;
  action_name?: string;
  target_type?: string;
  target?: { title?: string } | null;
  target_url?: string;
  created_at?: string;
}

interface GitLabProjectRaw {
  id?: number;
  path?: string;
  path_with_namespace?: string;
  name?: string;
  name_with_namespace?: string;
  default_branch?: string | null;
  web_url?: string;
  http_url_to_repo?: string;
}

interface GitLabBranchRaw {
  name?: string;
  can_push?: boolean;
  default?: boolean;
}

function mapTodo(t: GitLabTodoRaw): GitLabTodo {
  return {
    id: t.id,
    project: t.project?.name_with_namespace ?? t.project?.name ?? null,
    author: t.author?.name ?? t.author?.username ?? null,
    action: t.action_name ?? "unknown",
    targetType: t.target_type ?? "unknown",
    title: t.target?.title ?? "",
    url: t.target_url ?? null,
    createdAt: t.created_at ?? "",
  };
}

function mapProject(p: GitLabProjectRaw): GitLabProject | null {
  if (
    typeof p.id !== "number" ||
    !p.path ||
    !p.path_with_namespace ||
    !p.name ||
    !p.web_url ||
    !p.http_url_to_repo
  )
    return null;
  return {
    id: p.id,
    path: p.path,
    pathWithNamespace: p.path_with_namespace,
    name: p.name,
    nameWithNamespace: p.name_with_namespace ?? p.path_with_namespace,
    defaultBranch: p.default_branch ?? "main",
    webUrl: p.web_url,
    httpUrlToRepo: p.http_url_to_repo,
  };
}

function credFor(ctx: AppContext, sub: string) {
  return connectorCred(ctx, sub, "gitlab");
}

function gitlabApiUrl(instanceUrl: string, path: string): string {
  return `${normalizeBase(instanceUrl)}/api/v4${path}`;
}

async function gitlabGet<T>(
  ctx: AppContext,
  url: string,
  token: string,
  path: string,
): Promise<{ status: number; body: T | null }> {
  return connectorGet<T>(ctx.fetchImpl ?? fetch, url, `/api/v4${path}`, {
    "PRIVATE-TOKEN": token,
  });
}

async function gitlabGetManual<T>(
  ctx: AppContext,
  url: string,
  token: string,
  path: string,
): Promise<{ status: number; body: T | null }> {
  const res = await (ctx.fetchImpl ?? fetch)(gitlabApiUrl(url, path), {
    headers: { Accept: "application/json", "PRIVATE-TOKEN": token },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return { status: res.status, body: null };
  return { status: res.status, body: (await res.json()) as T };
}

/** GitLab project full paths contain at least namespace/project and no traversal segments. */
export function validGitLabProjectPath(value: string): boolean {
  if (!value || value.length > 1000) return false;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 32 || cp === 127 || ch === "\\") return false;
  }
  if (value.startsWith("/") || value.endsWith("/")) return false;
  const parts = value.split("/");
  return (
    parts.length >= 2 && parts.every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function normalizeInputUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value || value.length > 2048) return null;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) value = `https://${value}`;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
  return normalizeBase(`${u.origin}${u.pathname === "/" ? "" : u.pathname}`);
}

function instanceCandidates(input: string): string[] {
  const u = new URL(input);
  const segments = u.pathname.split("/").filter(Boolean);
  const candidates: string[] = [];
  for (let length = segments.length; length >= 0; length -= 1) {
    const path = length > 0 ? `/${segments.slice(0, length).join("/")}` : "";
    const candidate = `${u.origin}${path}`;
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }
  if (candidates.length <= 16) return candidates;
  const shortened = candidates.slice(0, 15);
  const origin = candidates[candidates.length - 1];
  if (origin && !shortened.includes(origin)) shortened.push(origin);
  return shortened;
}

/**
 * Resolve and verify a pasted GitLab web URL. Probes progressively shorter
 * same-host bases, never follows redirects, and stores only the canonical
 * instance base whose `/api/v4/user` accepts the PAT.
 */
export async function resolveGitLabInstance(
  fetchImpl: Fetch,
  raw: unknown,
  token: string,
): Promise<{ url: string | null; status: number }> {
  const input = normalizeInputUrl(raw);
  if (!input) return { url: null, status: 400 };
  let authStatus: number | undefined;
  for (const candidate of instanceCandidates(input)) {
    try {
      const res = await fetchImpl(`${candidate}/api/v4/user`, {
        headers: { Accept: "application/json", "PRIVATE-TOKEN": token },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 200) return { url: candidate, status: 200 };
      if ((res.status === 401 || res.status === 403) && authStatus === undefined) {
        authStatus = res.status;
      }
    } catch {
      // Try the next shorter same-host candidate; the aggregate result is unreachable.
    }
  }
  return { url: null, status: authStatus ?? 502 };
}

async function listTodos(ctx: AppContext, sub: string, limit: number) {
  const cred = credFor(ctx, sub);
  if (!cred) return { notConnected: true as const };
  const res = await gitlabGet<GitLabTodoRaw[]>(
    ctx,
    cred.url,
    cred.secret,
    `/todos?state=pending&per_page=${limit}`,
  );
  if (res.status === 401 || res.status === 403) return { rejected: true as const };
  if (!res.body) return { failed: res.status };
  return { todos: (res.body ?? []).map(mapTodo) };
}

export async function listProjects(ctx: AppContext, sub: string) {
  const cred = credFor(ctx, sub);
  if (!cred) return { notConnected: true as const };
  const projects: GitLabProject[] = [];
  let truncated = false;
  try {
    for (let page = 1; page <= 3; page += 1) {
      const res = await gitlabGet<GitLabProjectRaw[]>(
        ctx,
        cred.url,
        cred.secret,
        `/projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100&page=${page}`,
      );
      if (res.status === 401 || res.status === 403) return { rejected: true as const };
      if (!res.body) return { failed: res.status };
      for (const raw of res.body) {
        const project = mapProject(raw);
        if (project) projects.push(project);
      }
      if (res.body.length < 100) break;
      if (page === 3) truncated = true;
    }
  } catch {
    return { failed: 0 };
  }
  return { projects, truncated };
}

export async function projectByPath(
  ctx: AppContext,
  cred: { url: string; secret: string },
  path: string,
): Promise<{ project: GitLabProject } | { rejected: true } | { failed: number }> {
  try {
    const res = await gitlabGetManual<GitLabProjectRaw>(
      ctx,
      cred.url,
      cred.secret,
      `/projects/${encodeURIComponent(path)}`,
    );
    if (res.status === 401 || res.status === 403) return { rejected: true as const };
    if (!res.body) return { failed: res.status };
    const project = mapProject(res.body);
    if (!project) return { failed: res.status };
    return { project };
  } catch {
    return { failed: 0 };
  }
}


/** Fetch one exact branch through a numeric project id without following redirects. */
export async function branchByName(
  ctx: AppContext,
  cred: { url: string; secret: string },
  projectId: number,
  branch: string,
): Promise<{ branch: GitLabBranch } | { rejected: true } | { failed: number }> {
  try {
    const res = await gitlabGetManual<GitLabBranchRaw>(
      ctx,
      cred.url,
      cred.secret,
      `/projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`,
    );
    if (res.status === 401 || res.status === 403) return { rejected: true as const };
    if (!res.body) return { failed: res.status };
    if (!res.body.name || res.body.name.length > 200 || !validBranchName(res.body.name)) {
      return { failed: res.status };
    }
    return {
      branch: {
        name: res.body.name,
        canPush: res.body.can_push === true,
        default: res.body.default === true,
      },
    };
  } catch {
    return { failed: 0 };
  }
}

export async function listBranches(
  ctx: AppContext,
  sub: string,
  projectPath: string,
): Promise<
  | { invalid: true }
  | { notConnected: true }
  | { rejected: true }
  | { failed: number }
  | { branches: GitLabBranch[]; truncated: boolean }
> {
  if (!validGitLabProjectPath(projectPath)) return { invalid: true as const };
  const cred = credFor(ctx, sub);
  if (!cred) return { notConnected: true as const };
  const found = await projectByPath(ctx, cred, projectPath);
  if ("rejected" in found) return found;
  if ("failed" in found) return { failed: found.failed };
  const branches: GitLabBranch[] = [];
  let truncated = false;
  try {
    for (let page = 1; page <= 3; page += 1) {
      const res = await gitlabGet<GitLabBranchRaw[]>(
        ctx,
        cred.url,
        cred.secret,
        `/projects/${found.project.id}/repository/branches?per_page=100&page=${page}`,
      );
      if (res.status === 401 || res.status === 403) return { rejected: true as const };
      if (!res.body) return { failed: res.status };
      for (const raw of res.body) {
        if (!raw.name || raw.name.length > 200 || !validBranchName(raw.name)) continue;
        branches.push({
          name: raw.name,
          canPush: raw.can_push === true,
          default: raw.default === true,
        });
      }
      if (res.body.length < 100) break;
      if (page === 3) truncated = true;
    }
  } catch {
    return { failed: 0 };
  }
  return { branches, truncated };
}

function browsingError(res: { rejected?: true; failed?: number }, reply: {
  code: (status: number) => { send: (body: unknown) => unknown };
}) {
  if (res.rejected) return reply.code(401).send({ error: "gitlab rejected the token" });
  return reply.code(502).send({ error: `gitlab unreachable (${res.failed ?? 0})` });
}

export const gitlabModule: BffModule<GitLabConfig> = {
  id: "gitlab",
  version: "0.2.0",
  configSchema,

  notifications(ctx) {
    return {
      // Pending todos → einhub items; dedupe by todo id (D42/D43).
      async poll(sub) {
        const res = await listTodos(ctx, sub, 10);
        if (!("todos" in res) || !res.todos) return [];
        return res.todos.map((t) => ({
          sourceId: String(t.id),
          title: `${t.action}: ${t.title}`,
          body: [t.project, t.author].filter(Boolean).join(" · ") || undefined,
          at: t.createdAt || undefined,
        }));
      },
    };
  },

  chatTools(ctx): ChatTool[] {
    return [
      {
        name: "gitlab_todos",
        description:
          "List the user's pending GitLab todos — assignments, mentions, review requests, failed pipelines (project, author, action, title, link).",
        parameters: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Max todos to return (default 10, max 50)" },
          },
        },
        async call(args, sub) {
          const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
          const res = await listTodos(ctx, sub, limit);
          if ("notConnected" in res) return { error: "not_connected" };
          if ("rejected" in res) return { error: "gitlab rejected the token" };
          if ("failed" in res) return { error: `gitlab returned ${res.failed}` };
          return { todos: res.todos };
        },
      },
      {
        name: "gitlab_projects",
        description:
          "List GitLab projects the user can access for selection as note repositories (path with namespace, default branch, repository URL; maximum 300).",
        parameters: { type: "object", properties: {} },
        async call(_args, sub) {
          const res = await listProjects(ctx, sub);
          if ("notConnected" in res) return { error: "not_connected" };
          if ("rejected" in res) return { error: "gitlab rejected the token" };
          if ("failed" in res) return { error: `gitlab returned ${res.failed}` };
          return { projects: res.projects, truncated: res.truncated };
        },
      },
    ];
  },

  register(api, ctx, config) {
    const options: ConnectorOptions = {
      service: "gitlab",
      defaultUrl: config.URL,
      parseSecret: apiKeySecret,
      verify: async (fetchImpl, url, token) => {
        const res = await fetchImpl(gitlabApiUrl(url, "/user"), {
          headers: { "PRIVATE-TOKEN": token, Accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        return res.status;
      },
      resolve: async (raw, token) => resolveGitLabInstance(ctx.fetchImpl ?? fetch, raw, token),
    };
    registerConnectorRoutes(api, ctx, options);

    api.get("/todos", async (req, reply) => {
      const limit = Math.min(
        Math.max(Number((req.query as { limit?: string }).limit) || 20, 1),
        100,
      );
      const res = await listTodos(ctx, req.user.sub, limit);
      if ("notConnected" in res) return reply.code(424).send({ error: "not connected" });
      if ("rejected" in res) return reply.code(401).send({ error: "gitlab rejected the token" });
      if ("failed" in res)
        return reply.code(502).send({ error: `gitlab unreachable (${res.failed})` });
      return { todos: res.todos };
    });

    api.get("/projects", async (req, reply) => {
      const res = await listProjects(ctx, req.user.sub);
      if ("notConnected" in res) return reply.code(424).send({ error: "not connected" });
      if ("rejected" in res || "failed" in res) return browsingError(res, reply);
      return { projects: res.projects, truncated: res.truncated };
    });

    api.get("/branches", async (req, reply) => {
      const project = String((req.query as { project?: unknown }).project ?? "");
      const res = await listBranches(ctx, req.user.sub, project);
      if ("invalid" in res) return reply.code(400).send({ error: "invalid project" });
      if ("notConnected" in res) return reply.code(424).send({ error: "not connected" });
      if ("rejected" in res || "failed" in res) return browsingError(res, reply);
      return { branches: res.branches, truncated: res.truncated };
    });
  },
};

import { describe, expect, it } from "vitest";
import type { AppContext } from "../app.js";
import { fakeFetch, json, TEST_USER, testApp } from "../test-utils.js";
import { gitlabModule } from "./gitlab.js";

const HOST = "https://gitlab.test";
const RELATIVE = "https://example.test/gitlab";
const TOKEN = "good-key";

function project(id: number, pathWithNamespace: string) {
  const parts = pathWithNamespace.split("/");
  const path = parts[parts.length - 1];
  return {
    id,
    path,
    path_with_namespace: pathWithNamespace,
    name: path,
    name_with_namespace: pathWithNamespace.split("/").join(" / "),
    default_branch: "main",
    web_url: `${HOST}/${pathWithNamespace}`,
    http_url_to_repo: `${HOST}/${pathWithNamespace}.git`,
  };
}

function upstream(
  opts: {
    verifyPaths?: string[];
    projects?: Record<number, unknown[]>;
    branches?: Record<number, unknown[]>;
    projectLookupStatus?: number;
    redirectUserTo?: string;
    redirectProjectTo?: string;
  } = {},
) {
  const calls: { url: string; token?: string; method: string }[] = [];
  const verifyPaths = new Set(opts.verifyPaths ?? [HOST, RELATIVE]);
  const projects = opts.projects ?? { 1: [project(17, "group/sub/notes")] };
  const branches = opts.branches ?? {
    1: [
      { name: "main", can_push: true, default: true },
      { name: "readonly", can_push: false, default: false },
      { name: "bad..branch", can_push: true, default: false },
    ],
  };
  const fetchImpl = fakeFetch((url, init) => {
    const method = init?.method ?? "GET";
    const token = (init?.headers as Record<string, string> | undefined)?.["PRIVATE-TOKEN"];
    calls.push({ url, token, method });
    const u = new URL(url);
    for (const base of verifyPaths) {
      const api = `${base.replace(/\/+$/, "")}/api/v4`;
      if (url === `${api}/user`) {
        if (opts.redirectUserTo) {
          return new Response(null, { status: 302, headers: { location: opts.redirectUserTo } });
        }
        return token === TOKEN ? json({ username: "frodo" }) : json({}, 401);
      }
      if (
        u.pathname === new URL(`${api}/projects`).pathname &&
        url.startsWith(`${api}/projects?`)
      ) {
        const page = Number(u.searchParams.get("page") ?? "1");
        return json(projects[page] ?? []);
      }
      if (u.pathname === `${new URL(api).pathname}/api/v4/projects/group%2Fsub%2Fnotes`) {
        // unreachable shape — kept only to make accidental double-prefixes obvious
        return json({}, 500);
      }
      if (u.pathname.endsWith("/api/v4/projects/group%2Fsub%2Fnotes")) {
        if (opts.redirectProjectTo) {
          return new Response(null, { status: 302, headers: { location: opts.redirectProjectTo } });
        }
        return json(project(17, "group/sub/notes"), opts.projectLookupStatus ?? 200);
      }
      const branchMatch = /\/api\/v4\/projects\/17\/repository\/branches$/.exec(u.pathname);
      if (branchMatch) {
        const page = Number(u.searchParams.get("page") ?? "1");
        return json(branches[page] ?? []);
      }
    }
    return json({ error: `unexpected ${url}` }, 404);
  });
  return { fetchImpl, calls };
}

async function connect(
  app: { inject: (opts: unknown) => Promise<{ statusCode: number }> },
  auth: Record<string, string>,
  url = HOST,
) {
  return app.inject({
    method: "POST",
    url: "/api/gitlab/credentials",
    headers: { ...auth, "content-type": "application/json" },
    payload: { apiKey: TOKEN, url },
  });
}

describe("gitlab connector instance discovery", () => {
  it("stores a host-root instance base unchanged (FR-007)", async () => {
    const fake = upstream({ verifyPaths: [HOST] });
    const { app, auth, store } = await testApp({ fetchImpl: fake.fetchImpl });
    const res = await connect(app, auth);
    expect(res.statusCode).toBe(200);
    expect(store.getServiceCredential(TEST_USER.sub, "gitlab")?.url).toBe(HOST);
  });

  it("strips pasted project/group suffixes to the verifying host root (FR-007)", async () => {
    const fake = upstream({ verifyPaths: [HOST] });
    const { app, auth, store } = await testApp({ fetchImpl: fake.fetchImpl });
    const res = await connect(app, auth, `${HOST}/group/sub/project`);
    expect(res.statusCode).toBe(200);
    expect(store.getServiceCredential(TEST_USER.sub, "gitlab")?.url).toBe(HOST);
    expect(fake.calls.some((c) => c.url === `${HOST}/api/v4/user`)).toBe(true);
  });

  it("preserves a verified relative-URL base and strips pasted project suffixes below it (FR-007)", async () => {
    const fake = upstream({ verifyPaths: [RELATIVE] });
    const { app, auth, store } = await testApp({ fetchImpl: fake.fetchImpl });
    const direct = await connect(app, auth, RELATIVE);
    expect(direct.statusCode).toBe(200);
    expect(store.getServiceCredential(TEST_USER.sub, "gitlab")?.url).toBe(RELATIVE);

    const fake2 = upstream({ verifyPaths: [RELATIVE] });
    const second = await testApp({ fetchImpl: fake2.fetchImpl });
    const res = await connect(second.app, second.auth, `${RELATIVE}/group/project`);
    expect(res.statusCode).toBe(200);
    expect(second.store.getServiceCredential(TEST_USER.sub, "gitlab")?.url).toBe(RELATIVE);
  });

  it("rejects non-HTTP(S) input before probing (FR-007)", async () => {
    const fake = upstream({ verifyPaths: [HOST] });
    const { app, auth, store } = await testApp({ fetchImpl: fake.fetchImpl });
    const res = await connect(app, auth, "file:///etc/passwd");
    expect(res.statusCode).toBe(400);
    expect(store.getServiceCredential(TEST_USER.sub, "gitlab")).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });

  it("bounds instance-base probes to sixteen candidates for deep pasted paths (FR-007)", async () => {
    const fake = upstream({ verifyPaths: [HOST] });
    const { app, auth } = await testApp({ fetchImpl: fake.fetchImpl });
    const deep = `${HOST}/${Array.from({ length: 25 }, (_, i) => `p${i}`).join("/")}`;
    const res = await connect(app, auth, deep);
    expect(res.statusCode).toBe(200);
    const probes = fake.calls.filter((c) => c.url.endsWith("/api/v4/user"));
    expect(probes.length).toBeLessThanOrEqual(16);
    expect(probes[probes.length - 1]?.url).toBe(`${HOST}/api/v4/user`);
  });

  it("does not follow redirects while probing and stores nothing on auth failure (FR-007, SC-006)", async () => {
    const fake = upstream({ verifyPaths: [HOST], redirectUserTo: "https://evil.test/api/v4/user" });
    const { app, auth, store } = await testApp({ fetchImpl: fake.fetchImpl });
    const res = await connect(app, auth);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(store.getServiceCredential(TEST_USER.sub, "gitlab")).toBeUndefined();
    expect(fake.calls.some((c) => c.url.startsWith("https://evil.test/"))).toBe(false);
  });
});

describe("gitlab repository browsing", () => {
  async function connected(fake = upstream()) {
    const fixture = await testApp({ fetchImpl: fake.fetchImpl });
    await connect(fixture.app, fixture.auth);
    return { ...fixture, fake };
  }

  it("lists member projects with nested paths and safe metadata (FR-009)", async () => {
    const { app, auth } = await connected();
    expect((await app.inject({ url: "/api/gitlab/projects", headers: auth })).statusCode).toBe(200);
    const res = await app.inject({ url: "/api/gitlab/projects", headers: auth });
    expect(res.json()).toEqual({
      projects: [
        {
          id: 17,
          path: "notes",
          pathWithNamespace: "group/sub/notes",
          name: "notes",
          nameWithNamespace: "group / sub / notes",
          defaultBranch: "main",
          webUrl: `${HOST}/group/sub/notes`,
          httpUrlToRepo: `${HOST}/group/sub/notes.git`,
        },
      ],
      truncated: false,
    });
    expect(JSON.stringify(res.json())).not.toContain(TOKEN);
  });

  it("lists branches with push permission/default metadata and filters invalid names (FR-010)", async () => {
    const { app, auth } = await connected();
    const res = await app.inject({
      url: `/api/gitlab/branches?project=${encodeURIComponent("group/sub/notes")}`,
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      branches: [
        { name: "main", canPush: true, default: true },
        { name: "readonly", canPush: false, default: false },
      ],
      truncated: false,
    });
  });

  it("returns 424 when unconnected and 400 for invalid project paths (FR-009, FR-010)", async () => {
    const fake = upstream();
    const { app, auth } = await testApp({ fetchImpl: fake.fetchImpl });
    expect((await app.inject({ url: "/api/gitlab/projects", headers: auth })).statusCode).toBe(424);
    expect(
      (
        await app.inject({
          url: `/api/gitlab/branches?project=${encodeURIComponent("/bad")}`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("marks project and branch listings truncated after three full pages (FR-009, FR-010)", async () => {
    const manyProjects = Object.fromEntries(
      [1, 2, 3].map((page) => [
        page,
        Array.from({ length: 100 }, (_, i) => project(page * 1000 + i, `group/p${page}-${i}`)),
      ]),
    );
    const manyBranches = Object.fromEntries(
      [1, 2, 3].map((page) => [
        page,
        Array.from({ length: 100 }, (_, i) => ({
          name: `b${page}-${i}`,
          can_push: true,
          default: false,
        })),
      ]),
    );
    const { app, auth } = await connected(
      upstream({ projects: manyProjects, branches: manyBranches }),
    );
    const projects = await app.inject({ url: "/api/gitlab/projects", headers: auth });
    expect(projects.json().projects).toHaveLength(300);
    expect(projects.json().truncated).toBe(true);
    const branches = await app.inject({
      url: `/api/gitlab/branches?project=${encodeURIComponent("group/sub/notes")}`,
      headers: auth,
    });
    expect(branches.json().branches).toHaveLength(300);
    expect(branches.json().truncated).toBe(true);
  });

  it("does not follow project lookup redirects for branch listing (FR-010, FR-022)", async () => {
    const redirect = "https://evil.test/api/v4/projects/17/repository/branches";
    const { app, auth, fake } = await connected(
      upstream({ verifyPaths: [HOST], redirectProjectTo: redirect }),
    );
    const res = await app.inject({
      url: `/api/gitlab/branches?project=${encodeURIComponent("group/sub/notes")}`,
      headers: auth,
    });
    expect(res.statusCode).toBe(502);
    expect(fake.calls.some((c) => c.url.startsWith("https://evil.test/"))).toBe(false);
  });

  it("registers gitlab_projects beside gitlab_todos and no branch-listing tool (FR-012)", async () => {
    const fake = upstream();
    const { app, auth } = await testApp({ fetchImpl: fake.fetchImpl });
    const res = await app.inject({ url: "/api/einchat/tools", headers: auth });
    const names = res
      .json()
      .tools.filter((tool: { module: string }) => tool.module === "gitlab")
      .map((tool: { name: string }) => tool.name);
    expect(names).toEqual(["gitlab_todos", "gitlab_projects"]);
  });

  it("gitlab_projects answers not_connected and returns project output when connected (FR-012)", async () => {
    const fake = upstream({ verifyPaths: [HOST] });
    const fixture = await testApp({ fetchImpl: fake.fetchImpl });
    const ctx = {
      ...fixture,
      verifyToken: async () => TEST_USER,
      fetchImpl: fake.fetchImpl,
      nextcloud: null,
      modules: [],
      llm: null,
    } as unknown as AppContext;
    const tool = gitlabModule.chatTools?.(ctx, {}).find((t) => t.name === "gitlab_projects");
    expect(tool).toBeDefined();
    expect(await tool?.call({}, TEST_USER.sub)).toEqual({ error: "not_connected" });
    await connect(fixture.app, fixture.auth);
    const result = (await tool?.call({}, TEST_USER.sub)) as {
      projects?: { pathWithNamespace: string }[];
      truncated?: boolean;
    };
    expect(result.projects?.[0]?.pathWithNamespace).toBe("group/sub/notes");
    expect(result.truncated).toBe(false);
  });
});

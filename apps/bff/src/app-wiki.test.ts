import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { connect, fakeFetch, json, testApp, testEnv } from "./test-utils.js";

describe("wiki", () => {
  const P = "/remote.php/dav/files/frodo";
  const xmlResp = (entries: string) =>
    new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entries}</d:multistatus>`, {
      status: 207,
      headers: { "content-type": "application/xml" },
    });
  const dir = (href: string) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const file = (href: string, etag: string) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"${etag}"</d:getetag><d:getlastmodified>Wed, 01 Jan 2025 00:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;

  const davFiles: Record<string, string> = {
    ".Collectives/Handbook/Intro.md": "# Intro\n\nHello world.",
  };
  const davFetch = () =>
    fakeFetch((url, init) => {
      if (init?.method === "PROPFIND") {
        if (url.endsWith(`${P}/.Collectives`)) {
          return xmlResp(dir(`${P}/.Collectives/`) + dir(`${P}/.Collectives/Handbook/`));
        }
        if (url.endsWith(`${P}/.Collectives/Handbook`)) {
          return xmlResp(
            dir(`${P}/.Collectives/Handbook/`) +
              Object.keys(davFiles)
                .filter((p) => p.startsWith(".Collectives/Handbook/"))
                .map((p) => file(`${P}/${p}`, `e-${p}`))
                .join(""),
          );
        }
        return new Response("not found", { status: 404 });
      }
      const match = Object.entries(davFiles).find(([p]) => url.endsWith(`${P}/${p}`));
      if (match) return new Response(match[1]);
      return json({ error: `unexpected ${init?.method} ${url}` }, 500);
    });

  it("answers 424 when Nextcloud is not connected", async () => {
    const { app, auth } = await testApp();
    expect(
      (await app.inject({ method: "GET", url: "/api/wiki/tree", headers: auth })).statusCode,
    ).toBe(424);
  });

  it("syncs, serves tree/page/search, and prunes deleted files", async () => {
    const { app, auth, store, secrets } = await testApp({ fetchImpl: davFetch() });
    connect(store, secrets);

    const sync = await app.inject({ method: "POST", url: "/api/wiki/sync", headers: auth });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().pages).toBe(1);

    const tree = await app.inject({ method: "GET", url: "/api/wiki/tree", headers: auth });
    expect(tree.statusCode).toBe(200);
    expect(tree.json().pages).toEqual([
      {
        path: "Handbook/Intro.md",
        title: "Intro",
        collective: "Handbook",
        mtime: "Wed, 01 Jan 2025 00:00:00 GMT",
      },
    ]);

    const page = await app.inject({
      method: "GET",
      url: "/api/wiki/page?path=Handbook%2FIntro.md",
      headers: auth,
    });
    expect(page.statusCode).toBe(200);
    expect(page.json().content).toBe("# Intro\n\nHello world.");

    const search = await app.inject({
      method: "GET",
      url: "/api/wiki/search?q=world",
      headers: auth,
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().results).toHaveLength(1);
    expect(search.json().results[0].snippet).toContain("Hello world.");

    // File deleted upstream → pruned on next sync.
    delete davFiles[".Collectives/Handbook/Intro.md"];
    await app.inject({ method: "POST", url: "/api/wiki/sync", headers: auth });
    const empty = await app.inject({
      method: "GET",
      url: "/api/wiki/page?path=Handbook%2FIntro.md",
      headers: auth,
    });
    expect(empty.statusCode).toBe(404);
  });

  it("discovers the per-user collectives folder via the user_folder setting", async () => {
    const fetchImpl = fakeFetch((url, init) => {
      if (url.includes("/collectives/api/v1.0/settings/user/user_folder")) {
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200 },
            data: { user_folder: "Docs/SharedNotes" },
          },
        });
      }
      if (init?.method === "PROPFIND") {
        if (url.endsWith(`${P}/Docs/SharedNotes`)) {
          return xmlResp(dir(`${P}/Docs/SharedNotes/`) + dir(`${P}/Docs/SharedNotes/Handbook/`));
        }
        if (url.endsWith(`${P}/Docs/SharedNotes/Handbook`)) {
          return xmlResp(
            dir(`${P}/Docs/SharedNotes/Handbook/`) +
              file(`${P}/Docs/SharedNotes/Handbook/Guide.md`, "e-guide"),
          );
        }
        return new Response("not found", { status: 404 });
      }
      if (url.endsWith(`${P}/Docs/SharedNotes/Handbook/Guide.md`)) {
        return new Response("# Guide");
      }
      return json({ error: `unexpected ${init?.method} ${url}` }, 500);
    });
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const tree = await app.inject({ method: "GET", url: "/api/wiki/tree", headers: auth });
    expect(tree.statusCode).toBe(200);
    expect(tree.json().pages).toEqual([
      {
        path: "Handbook/Guide.md",
        title: "Guide",
        collective: "Handbook",
        mtime: "Wed, 01 Jan 2025 00:00:00 GMT",
      },
    ]);
  });

  it("reports an empty mirror when Collectives is not installed", async () => {
    const fetchImpl = fakeFetch(() => new Response("not found", { status: 404 }));
    const { app, auth, store, secrets } = await testApp({ fetchImpl });
    connect(store, secrets);
    const res = await app.inject({ method: "GET", url: "/api/wiki/tree", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().pages).toEqual([]);
  });

  it("mirrors a local directory via MODULE_WIKI_SOURCE_DIR (basename = collective)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "einring-wiki-"));
    await mkdir(join(dir, "Sub"), { recursive: true });
    await mkdir(join(dir, ".obsidian"), { recursive: true });
    await writeFile(join(dir, "Readme.md"), "# WIT\n\nRoot page.");
    await writeFile(join(dir, "Sub", "Page.md"), "# Sub\n\nNested page.");
    await writeFile(join(dir, ".obsidian", "app.json"), "{}");
    try {
      const { app, auth, store, secrets } = await testApp({
        config: loadConfig({ ...testEnv(), MODULE_WIKI_SOURCE_DIR: dir }),
      });
      connect(store, secrets);
      const tree = await app.inject({ method: "GET", url: "/api/wiki/tree", headers: auth });
      expect(tree.statusCode).toBe(200);
      const collective = basename(dir);
      expect(
        tree
          .json()
          .pages.map((p: { path: string }) => p.path)
          .sort(),
      ).toEqual([`${collective}/Readme.md`, `${collective}/Sub/Page.md`]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

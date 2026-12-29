import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class GitError extends Error {
  constructor(
    message: string,
    readonly code: "spawn" | "timeout" | "git" = "git",
  ) {
    super(message);
  }
}

export interface GitRunOptions {
  cwd?: string;
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  secret?: string;
}

function redact(text: string, secret?: string): string {
  let out = Array.from(text)
    .filter((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp > 31 || cp === 9 || cp === 10 || cp === 13;
    })
    .join("");
  if (secret) {
    out = out.split(secret).join("[redacted]");
    out = out.split(Buffer.from(`x-access-token:${secret}`).toString("base64")).join("[redacted]");
  }
  return out.slice(0, 800);
}

export async function runGit(args: string[], opts: GitRunOptions = {}): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new GitError("git operation timed out", "timeout"));
    }, timeoutMs);
    child.stdout.on("data", (d) => stdout.push(Buffer.from(d)));
    child.stderr.on("data", (d) => stderr.push(Buffer.from(d)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new GitError(redact(err.message, opts.secret), "spawn"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const errText = redact(Buffer.concat(stderr).toString("utf8"), opts.secret);
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new GitError(errText || `git exited with ${code}`));
    });
    child.stdin.on("error", () => {});
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

export interface GitAuth {
  webUrl: string;
  token: string;
  /** False disables Git transport redirect following for identity-sensitive backends. */
  followRedirects?: boolean;
}

export interface TreeEntry {
  type: "blob" | "tree";
  path: string;
  sha: string;
}

function authEnv(auth: GitAuth): NodeJS.ProcessEnv {
  const base = auth.webUrl.replace(/\/+$/, "");
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${auth.token}`).toString("base64")}`;
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: auth.followRedirects === false ? "3" : "2",
    GIT_CONFIG_KEY_0: `http.${base}/.extraheader`,
    GIT_CONFIG_VALUE_0: header,
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
  };
  if (auth.followRedirects === false) {
    env.GIT_CONFIG_KEY_2 = "http.followRedirects";
    env.GIT_CONFIG_VALUE_2 = "false";
  }
  return env;
}

/** Git operations for one user-owned bare cache. The remote URL never contains credentials. */
export class EinGit {
  constructor(
    readonly cacheDir: string,
    readonly remoteUrl: string,
    readonly branch: string,
    readonly auth: GitAuth | null,
    readonly timeoutMs = 20_000,
  ) {}

  static repoUrl(
    webUrl: string,
    owner: string,
    repo: string,
    opts: { preserveInstancePath?: boolean } = {},
  ): string {
    // GitHub instance URLs are host-root only — a pasted profile or repository
    // path must not leak into the clone URL. GitLab may legitimately live under
    // a relative instance path, which callers opt into preserving after instance
    // discovery. Non-http(s) bases (file:// test fixtures) are used as-is.
    let base = webUrl.replace(/\/+$/, "");
    try {
      const u = new URL(webUrl);
      if ((u.protocol === "http:" || u.protocol === "https:") && !opts.preserveInstancePath) {
        base = u.origin;
      }
    } catch {
      // keep the raw base
    }
    return `${base}/${owner}/${repo}.git`;
  }

  get repoGit(): string {
    return join(this.cacheDir, "repo.git");
  }

  private env(): NodeJS.ProcessEnv | undefined {
    return this.auth ? authEnv(this.auth) : undefined;
  }

  private async git(args: string[], opts: Omit<GitRunOptions, "secret"> = {}) {
    return runGit(args, {
      ...opts,
      env: { ...this.env(), ...opts.env },
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      secret: this.auth?.token,
    });
  }

  async removeCache(): Promise<void> {
    rmSync(this.cacheDir, { recursive: true, force: true });
  }

  async prepare(): Promise<void> {
    mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
    chmodSync(this.cacheDir, 0o700);
    if (!existsSync(this.repoGit)) {
      const base = ["clone", "--bare", "--single-branch", "--branch", this.branch, "--depth", "1"];
      try {
        await this.git([...base, "--filter=blob:none", this.remoteUrl, this.repoGit]);
      } catch {
        rmSync(this.repoGit, { recursive: true, force: true });
        await this.git([...base, this.remoteUrl, this.repoGit]);
      }
    }
    await this.fetchUpstream();
  }

  async fetchUpstream(): Promise<string> {
    await this.git([
      "--git-dir",
      this.repoGit,
      "fetch",
      "--depth=1",
      "--no-tags",
      "origin",
      `+refs/heads/${this.branch}:refs/einnote/upstream`,
    ]);
    return (await this.git(["--git-dir", this.repoGit, "rev-parse", "refs/einnote/upstream"]))
      .toString("utf8")
      .trim();
  }

  async upstreamHead(): Promise<string> {
    return (await this.git(["--git-dir", this.repoGit, "rev-parse", "refs/einnote/upstream"]))
      .toString("utf8")
      .trim();
  }

  async listTree(path = ""): Promise<TreeEntry[]> {
    const args = ["--git-dir", this.repoGit, "ls-tree", "refs/einnote/upstream"];
    if (path) args.push("--", `${path.replace(/\/+$/, "")}/`);
    const out = (await this.git(args)).toString("utf8");
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const m = /^\d+ (\w+) ([0-9a-f]+)\t(.+)$/.exec(line);
        if (!m) throw new GitError("unexpected git ls-tree output");
        return { type: m[1] as "blob" | "tree", sha: m[2] ?? "", path: m[3] ?? "" };
      });
  }

  async blobSha(path: string): Promise<string | null> {
    const out = (
      await this.git(["--git-dir", this.repoGit, "ls-tree", "refs/einnote/upstream", "--", path])
    ).toString("utf8");
    const m = /^\d+ blob ([0-9a-f]+)\t/.exec(out);
    return m?.[1] ?? null;
  }

  async blobSize(sha: string): Promise<number> {
    const out = await this.git(["--git-dir", this.repoGit, "cat-file", "-s", sha]);
    return Number(out.toString("utf8").trim());
  }

  async readBlob(sha: string, maxBytes: number): Promise<Buffer> {
    const size = await this.blobSize(sha);
    if (size > maxBytes) throw new GitError("note exceeds maximum size");
    return this.git(["--git-dir", this.repoGit, "cat-file", "blob", sha]);
  }

  async hashContent(content: string | Buffer, write = false): Promise<string> {
    const args = ["--git-dir", this.repoGit, "hash-object"];
    if (write) args.push("-w");
    args.push("--stdin");
    return (await this.git(args, { input: content })).toString("utf8").trim();
  }

  async commitFiles(
    parent: string,
    files: { path: string; content: string | Buffer }[],
    author: { name: string; email: string },
  ): Promise<string> {
    const indexDir = await mkdtemp(join(tmpdir(), "einnote-index-"));
    const indexFile = join(indexDir, "index");
    const env = { ...this.env(), GIT_INDEX_FILE: indexFile };
    try {
      await this.git(["--git-dir", this.repoGit, "read-tree", parent], { env });
      for (const file of files) {
        const sha = await this.hashContent(file.content, true);
        await this.git(
          [
            "--git-dir",
            this.repoGit,
            "update-index",
            "--add",
            "--cacheinfo",
            `100644,${sha},${file.path}`,
          ],
          { env },
        );
      }
      const tree = (await this.git(["--git-dir", this.repoGit, "write-tree"], { env }))
        .toString("utf8")
        .trim();
      const commitEnv = {
        ...env,
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_COMMITTER_NAME: author.name,
        GIT_COMMITTER_EMAIL: author.email,
      };
      return (
        await this.git(["--git-dir", this.repoGit, "commit-tree", tree, "-p", parent], {
          input: "Sync EinNote notes\n",
          env: commitEnv,
        })
      )
        .toString("utf8")
        .trim();
    } finally {
      rmSync(indexDir, { recursive: true, force: true });
    }
  }

  async push(commit: string): Promise<void> {
    await this.git([
      "--git-dir",
      this.repoGit,
      "push",
      "origin",
      `${commit}:refs/heads/${this.branch}`,
    ]);
  }
}

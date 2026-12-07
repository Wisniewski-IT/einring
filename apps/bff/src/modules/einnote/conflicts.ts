import type { EinnoteNoteRow, EinnoteSourceRow, Store } from "../../db.js";
import type { EinGit } from "./git.js";

function decodeUtf8(buf: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(buf);
}

function stampUtc(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
}

function conflictCopyBase(path: string, date = new Date()): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? `${path.slice(0, slash + 1)}` : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const stem = name.replace(/\.md$/i, "");
  return `${dir}${stem}.conflict-${stampUtc(date)}.md`;
}

async function copyPath(git: EinGit, original: string): Promise<string> {
  const base = conflictCopyBase(original);
  if ((await git.blobSha(base)) === null) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = base.replace(/\.md$/i, `-${n}.md`);
    if ((await git.blobSha(candidate)) === null) return candidate;
  }
  throw new Error("no collision-free conflict copy path");
}

export async function resolveConflict(
  store: Store,
  source: EinnoteSourceRow,
  note: EinnoteNoteRow,
  git: EinGit,
  maxNoteBytes: number,
  resolution: "local" | "remote" | "both",
): Promise<{ note: EinnoteNoteRow; conflictCopyPath?: string }> {
  await git.prepare();
  const head = await git.upstreamHead();
  const remoteSha = await git.blobSha(note.path);
  const newest = store.getEinnoteNote(note.sub, note.id);
  if (!newest) throw new Error("note not found");

  if (resolution === "local") {
    const mirrorSha = await git.hashContent(newest.mirrorContent);
    let baseCommitSha = head;
    if (remoteSha !== mirrorSha) {
      const commit = await git.commitFiles(
        head,
        [{ path: note.path, content: newest.mirrorContent }],
        { name: "EinNote", email: "einnote@einring.invalid" },
      );
      await git.push(commit);
      baseCommitSha = commit;
      store.updateEinnoteSourceSync(source.sub, source.id, { lastCommitSha: commit });
    }
    store.deleteEinnoteConflict(note.sub, note.id);
    const updated = store.updateEinnoteNoteState(note.sub, note.id, {
      expectedMirrorRev: newest.mirrorRev,
      baseCommitSha,
      baseBlobSha: mirrorSha,
      lastRemoteBlobSha: mirrorSha,
      syncState: "synced",
    });
    if (!updated) throw new Error("note changed during conflict resolution");
    return { note: updated };
  }

  let createdCopyPath: string | undefined;
  let upstreamCommitSha = head;
  if (resolution === "both") {
    if (!remoteSha) throw new Error("original file is missing upstream");
    const copy = await copyPath(git, note.path);
    createdCopyPath = copy;
    const commit = await git.commitFiles(head, [{ path: copy, content: newest.mirrorContent }], {
      name: "EinNote",
      email: "einnote@einring.invalid",
    });
    await git.push(commit);
    upstreamCommitSha = commit;
    store.updateEinnoteSourceSync(source.sub, source.id, { lastCommitSha: commit });
  }

  if (!remoteSha) {
    store.deleteEinnoteConflict(note.sub, note.id);
    const missing = store.updateEinnoteNoteState(note.sub, note.id, {
      lastRemoteBlobSha: null,
      syncState: "missing_upstream",
    });
    if (!missing) throw new Error("note update failed");
    return { note: missing };
  }

  const remoteContent = decodeUtf8(await git.readBlob(remoteSha, maxNoteBytes));
  store.deleteEinnoteConflict(note.sub, note.id);
  const updated = store.updateEinnoteNoteState(note.sub, note.id, {
    mirrorContent: remoteContent,
    incrementMirrorRev: true,
    expectedMirrorRev: newest.mirrorRev,
    baseCommitSha: upstreamCommitSha,
    baseBlobSha: remoteSha,
    lastRemoteBlobSha: remoteSha,
    syncState: "synced",
  });
  if (!updated) throw new Error("note update failed");
  return {
    note: updated,
    conflictCopyPath: createdCopyPath,
  };
}

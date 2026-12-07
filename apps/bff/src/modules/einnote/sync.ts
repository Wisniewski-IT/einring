import { randomUUID } from "node:crypto";
import type { EinnoteSourceRow, Store } from "../../db.js";
import { classifyNote } from "./classify.js";
import type { EinGit } from "./git.js";

export interface EinnoteSyncResult {
  status: "ok" | "error" | "sync_in_progress";
  committed: number;
  pulled: number;
  conflicts: number;
  missing: number;
  errors: string[];
  commitSha?: string;
}

const okResult = (): EinnoteSyncResult => ({
  status: "ok",
  committed: 0,
  pulled: 0,
  conflicts: 0,
  missing: 0,
  errors: [],
});

function decodeUtf8(buf: Buffer): string {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return decoder.decode(buf);
}

export async function runSourceSync(
  store: Store,
  source: EinnoteSourceRow,
  git: EinGit,
  maxNoteBytes: number,
  retry = true,
): Promise<EinnoteSyncResult> {
  const result = okResult();
  try {
    await git.prepare();
    const head = await git.upstreamHead();
    const notes = store.listEinnoteNotes(source.sub, source.id);
    const pushes: { id: string; path: string; content: string; rev: number; blobSha: string }[] =
      [];

    for (const note of notes) {
      const mirrorSha = await git.hashContent(note.mirrorContent);
      const remoteSha = await git.blobSha(note.path);
      const openConflict = store.getEinnoteConflict(note.sub, note.id) !== undefined;
      const c = classifyNote({
        baseBlobSha: note.baseBlobSha,
        mirrorBlobSha: mirrorSha,
        remoteBlobSha: remoteSha,
        hasOpenConflict: openConflict,
      });

      if (c.action === "missing") {
        result.missing += 1;
        store.updateEinnoteNoteState(note.sub, note.id, {
          lastRemoteBlobSha: null,
          syncState: "missing_upstream",
        });
        continue;
      }

      if (c.action === "conflict" && remoteSha) {
        result.conflicts += 1;
        const remoteContent = decodeUtf8(await git.readBlob(remoteSha, maxNoteBytes));
        store.upsertEinnoteConflict({
          id: store.getEinnoteConflict(note.sub, note.id)?.id ?? randomUUID(),
          sub: note.sub,
          noteId: note.id,
          baseBlobSha: note.baseBlobSha,
          remoteBlobSha: remoteSha,
          remoteContent,
        });
        store.updateEinnoteNoteState(note.sub, note.id, {
          lastRemoteBlobSha: remoteSha,
          syncState: "conflicted",
        });
        continue;
      }

      if (c.action === "pull" && remoteSha) {
        const remoteContent = decodeUtf8(await git.readBlob(remoteSha, maxNoteBytes));
        const updated = store.updateEinnoteNoteState(note.sub, note.id, {
          mirrorContent: remoteContent,
          incrementMirrorRev: true,
          expectedMirrorRev: note.mirrorRev,
          baseCommitSha: head,
          baseBlobSha: remoteSha,
          lastRemoteBlobSha: remoteSha,
          syncState: "synced",
        });
        if (updated) {
          result.pulled += 1;
          store.deleteEinnoteConflict(note.sub, note.id);
        } else {
          result.conflicts += 1;
          store.upsertEinnoteConflict({
            id: randomUUID(),
            sub: note.sub,
            noteId: note.id,
            baseBlobSha: note.baseBlobSha,
            remoteBlobSha: remoteSha,
            remoteContent,
          });
          store.updateEinnoteNoteState(note.sub, note.id, { syncState: "conflicted" });
        }
        continue;
      }

      if (c.action === "push") {
        pushes.push({
          id: note.id,
          path: note.path,
          content: note.mirrorContent,
          rev: note.mirrorRev,
          blobSha: mirrorSha,
        });
        continue;
      }

      store.updateEinnoteNoteState(note.sub, note.id, {
        baseCommitSha: head,
        baseBlobSha: remoteSha,
        lastRemoteBlobSha: remoteSha,
        syncState: "synced",
      });
      store.deleteEinnoteConflict(note.sub, note.id);
    }

    let commitSha: string | undefined;
    if (pushes.length > 0) {
      commitSha = await git.commitFiles(
        head,
        pushes.map((p) => ({ path: p.path, content: p.content })),
        { name: "EinNote", email: "einnote@einring.invalid" },
      );
      try {
        await git.push(commitSha);
      } catch (err) {
        if (!retry) throw err;
        await git.fetchUpstream();
        return runSourceSync(store, source, git, maxNoteBytes, false);
      }
      result.committed = pushes.length;
      result.commitSha = commitSha;
      for (const pushed of pushes) {
        const statePatch = {
          baseCommitSha: commitSha,
          baseBlobSha: pushed.blobSha,
          lastRemoteBlobSha: pushed.blobSha,
        };
        const markedSynced = store.updateEinnoteNoteState(source.sub, pushed.id, {
          ...statePatch,
          expectedMirrorRev: pushed.rev,
          syncState: "synced",
        });
        if (!markedSynced) {
          // The push did synchronize the snapshot. A newer mirror write must not lose that
          // base advancement - it simply remains a pending local change on top of it.
          store.updateEinnoteNoteState(source.sub, pushed.id, {
            ...statePatch,
            syncState: "local_changes",
          });
        }
      }
    }

    store.updateEinnoteSourceSync(source.sub, source.id, {
      lastSyncAt: new Date().toISOString(),
      lastSyncError: null,
      lastCommitSha: commitSha ?? source.lastCommitSha,
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : "sync failed";
    store.updateEinnoteSourceSync(source.sub, source.id, {
      lastSyncAt: new Date().toISOString(),
      lastSyncError: message,
    });
    for (const note of store.listEinnoteNotes(source.sub, source.id)) {
      store.updateEinnoteNoteState(source.sub, note.id, { syncState: "error" });
    }
    return { ...result, status: "error", errors: [message] };
  }
}

type Lane = { running?: Promise<unknown>; queued?: Promise<unknown> };
const lanes = new Map<string, Lane>();

/** Serialize sync per user+source and coalesce concurrent triggers to one follow-up run. */
export function enqueueKeyed<T>(key: string, work: () => Promise<T>): Promise<T> {
  const lane = lanes.get(key) ?? {};
  lanes.set(key, lane);
  if (lane.running) {
    if (!lane.queued) {
      lane.queued = lane.running
        .catch(() => undefined)
        .then(() => enqueueKeyed(key, work))
        .finally(() => {
          lane.queued = undefined;
        });
    }
    return lane.queued as Promise<T>;
  }
  const running = work().finally(() => {
    lane.running = undefined;
    if (!lane.queued) lanes.delete(key);
  });
  lane.running = running;
  return running;
}

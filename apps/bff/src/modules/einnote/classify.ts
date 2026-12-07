import type { EinnoteSyncState } from "../../db.js";

export interface ClassifyInput {
  baseBlobSha: string | null;
  mirrorBlobSha: string;
  remoteBlobSha: string | null;
  hasOpenConflict: boolean;
}

export type ClassifyAction = "noop" | "push" | "pull" | "conflict" | "missing";

export function classifyNote(input: ClassifyInput): {
  state: EinnoteSyncState;
  action: ClassifyAction;
} {
  const { baseBlobSha, mirrorBlobSha, remoteBlobSha, hasOpenConflict } = input;
  if (remoteBlobSha === null) return { state: "missing_upstream", action: "missing" };
  if (mirrorBlobSha === remoteBlobSha) return { state: "synced", action: "noop" };
  if (hasOpenConflict) return { state: "conflicted", action: "conflict" };
  const localChanged = mirrorBlobSha !== baseBlobSha;
  const remoteChanged = remoteBlobSha !== baseBlobSha;
  if (localChanged && remoteChanged) return { state: "conflicted", action: "conflict" };
  if (localChanged) return { state: "local_changes", action: "push" };
  if (remoteChanged) return { state: "remote_changes", action: "pull" };
  return { state: "synced", action: "noop" };
}

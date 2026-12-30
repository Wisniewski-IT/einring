import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isDesktop } from "~/config";

/**
 * Thin wrapper around the Rust commands in `apps/desktop/src-tauri`.
 * Everything here is a no-op outside the Tauri shell (`isDesktop`).
 */

export interface TranscribeStatus {
  meeting: boolean;
  dictation: boolean;
  processing: boolean;
  pending_retry: boolean;
}

export interface OutcomeSegment {
  speaker: string | null;
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface PipelineOutcome {
  kind: "meeting" | "dictation";
  text: string;
  language: string | null;
  duration_ms: number;
  backend: "local" | "cloud";
  segments: OutcomeSegment[];
}

export type ModelState = "ready" | "missing" | "downloading" | "error";

export interface ModelStatus {
  id: string;
  state: ModelState;
  bytes_done: number;
  bytes_total: number | null;
  error: string | null;
}

export interface ProgressEvent {
  phase: "preparing" | "transcribing" | "diarizing" | "aligning";
  detail?: string;
}

export interface ModelProgressEvent {
  id: string;
  done: number;
  total: number | null;
}

export type SttBackend = "local" | "cloud";
export type SessionKind = "meeting" | "dictation";

export const tauriBridge = {
  available: isDesktop,

  status: () => invoke<TranscribeStatus>("transcribe_status"),

  start: (kind: SessionKind, backend: SttBackend, bffUrl: string, token: string) =>
    invoke<{ kind: SessionKind }>("transcribe_start", {
      kind,
      backend,
      bffUrl,
      accessToken: token,
    }),

  stop: () => invoke<PipelineOutcome>("transcribe_stop"),

  retry: (backend: SttBackend, bffUrl: string, token: string) =>
    invoke<PipelineOutcome>("transcribe_retry", { backend, bffUrl, accessToken: token }),

  discard: () => invoke<void>("transcribe_discard"),

  modelsStatus: () => invoke<ModelStatus[]>("models_status"),
  modelsDownload: () => invoke<ModelStatus[]>("models_download"),
  modelsDelete: (id: string) => invoke<void>("models_delete", { id }),

  hotkeyGet: () => invoke<string>("dictation_hotkey_get"),
  hotkeySet: (accel: string) => invoke<void>("dictation_hotkey_set", { accel }),

  onProgress: (cb: (p: ProgressEvent) => void): Promise<UnlistenFn> =>
    listen<ProgressEvent>("transcribe://progress", (e) => cb(e.payload)),

  onDictationHotkey: (cb: () => void): Promise<UnlistenFn> =>
    listen("transcribe://dictation-hotkey", () => cb()),

  onModelProgress: (cb: (p: ModelProgressEvent) => void): Promise<UnlistenFn> =>
    listen<ModelProgressEvent>("models://progress", (e) => cb(e.payload)),
};

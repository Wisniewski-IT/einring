import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { useAuth } from "~/auth/AuthProvider";
import { config } from "~/config";
import { type SttBackend, type TranscribeStatus, tauriBridge } from "./tauri";

/** Poll the Rust session state (recording / processing / pending retry). */
export function useTranscribeStatus(enabled = true) {
  return useQuery({
    queryKey: ["transcribe", "status"],
    queryFn: () => tauriBridge.status(),
    enabled: enabled && tauriBridge.available,
    refetchInterval: 3_000,
  });
}

/** Resolve the effective STT backend: explicit setting wins; "auto" prefers
 * on-device when the ASR model is installed, cloud when configured. */
export async function resolveBackend(
  pref: "auto" | "local" | "cloud" | undefined,
  cloudConfigured: boolean,
): Promise<SttBackend> {
  if (pref === "local" || pref === "cloud") return pref;
  try {
    const models = await tauriBridge.modelsStatus();
    const asr = models.find((m) => m.id === "asr-orukeet");
    if (asr?.state === "ready") return "local";
  } catch {
    // fall through to cloud/default
  }
  return cloudConfigured ? "cloud" : "local";
}

/** Invoke helper: every command needs the BFF URL + the user's access token. */
export function useTauriCredentials() {
  const { getAccessToken } = useAuth();
  return useCallback(async () => {
    const token = (await getAccessToken()) ?? "";
    return { bffUrl: config.apiUrl, token };
  }, [getAccessToken]);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "–";
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

export function formatClock(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export type { SttBackend, TranscribeStatus };

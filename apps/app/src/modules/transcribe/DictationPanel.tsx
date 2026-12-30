import { useQueryClient } from "@tanstack/react-query";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { useTranscribeSettings } from "~/api/hooks";
import { resolveBackend, useTauriCredentials } from "./state";
import { type ProgressEvent, tauriBridge } from "./tauri";

type Phase = "idle" | "recording" | "processing" | "done";

/**
 * Global dictation surface (US2, FR-007/FR-011): the Rust global hotkey emits
 * `transcribe://dictation-hotkey`; this panel toggles dictation, shows
 * progress, and offers the result for manual copy. Never persisted.
 */
export function DictationPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const credentials = useTauriCredentials();
  const settings = useTranscribeSettings(tauriBridge.available);
  const [phase, setPhase] = useState<Phase>("idle");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [copied, setCopied] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const unlisteners = useRef<UnlistenFn[]>([]);

  useEffect(() => {
    if (!tauriBridge.available) return;
    let cancelled = false;
    void (async () => {
      const offs = await Promise.all([
        tauriBridge.onDictationHotkey(() => void toggleRef.current()),
        // Progress events are shared with meeting recordings — only track them
        // while this panel is processing a dictation, otherwise a stale event
        // leaves an undismissable empty card on screen.
        tauriBridge.onProgress((p) => {
          if (phaseRef.current === "processing") setProgress(p);
        }),
      ]);
      if (cancelled) offs.forEach((u) => void u());
      else unlisteners.current = offs;
    })();
    return () => {
      cancelled = true;
      unlisteners.current.forEach((u) => void u());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleRef = useRef<() => Promise<void>>(async () => {});

  const finish = async () => {
    setPhase("processing");
    setProgress(null);
    setError(null);
    try {
      const outcome = await tauriBridge.stop();
      setText(outcome.text);
      setPhase("done");
      void qc.invalidateQueries({ queryKey: ["transcribe", "status"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProgress(null);
      setPhase("idle");
      void qc.invalidateQueries({ queryKey: ["transcribe", "status"] });
    }
  };

  const toggle = async () => {
    if (phaseRef.current === "recording") {
      await finish();
      return;
    }
    if (phaseRef.current !== "idle") return;
    try {
      const status = await tauriBridge.status();
      if (status.meeting || status.processing || status.dictation) {
        setRefused(true);
        window.setTimeout(() => setRefused(false), 4_000);
        return;
      }
      const backend = await resolveBackend(
        settings.data?.backend,
        settings.data?.cloud.configured === true,
      );
      const { bffUrl, token } = await credentials();
      await tauriBridge.start("dictation", backend, bffUrl, token);
      setError(null);
      setText("");
      setPhase("recording");
      void qc.invalidateQueries({ queryKey: ["transcribe", "status"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  toggleRef.current = toggle;

  const close = () => {
    setPhase("idle");
    setText("");
    setError(null);
    setProgress(null);
    setCopied(false);
  };

  const copy = async () => {
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2_000);
  };

  const visible =
    phase !== "idle" || text.length > 0 || error !== null || refused || progress !== null;
  if (!visible) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 w-96 max-w-[calc(100vw-2rem)]">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            {phase === "recording" && <span className="status-dot status-dot--dnd" aria-hidden />}
            {t("modules.transcribe.dictation.title")}
            {phase !== "recording" && (
              <Button
                variant="outlined"
                size="sm"
                className="ml-auto"
                onClick={close}
                aria-label={t("modules.transcribe.dictation.close")}
              >
                ✕
              </Button>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="stack">
          {refused && <div className="alert">{t("modules.transcribe.dictation.refused")}</div>}
          {phase === "recording" && (
            <>
              <p className="muted">{t("modules.transcribe.dictation.recordingHint")}</p>
              <div className="row">
                <Button variant="filled" size="sm" onClick={() => void finish()}>
                  {t("modules.transcribe.dictation.stop")}
                </Button>
              </div>
            </>
          )}
          {phase === "processing" && (
            <p className="muted">
              {t(`modules.transcribe.progress.${progress?.phase ?? "transcribing"}`)}
            </p>
          )}
          {phase === "done" && text && (
            <>
              <Textarea readOnly value={text} rows={6} className="max-h-48 overflow-y-auto" />
              <div className="row">
                <Button variant="filled" size="sm" onClick={() => void copy()}>
                  {copied
                    ? t("modules.transcribe.dictation.copied")
                    : t("modules.transcribe.dictation.copy")}
                </Button>
                <Button variant="outlined" size="sm" onClick={close}>
                  {t("modules.transcribe.dictation.close")}
                </Button>
              </div>
            </>
          )}
          {error && (
            <>
              <div className="alert alert--danger">{error}</div>
              <div className="row">
                <Button variant="outlined" size="sm" onClick={close}>
                  {t("modules.transcribe.dictation.close")}
                </Button>
              </div>
            </>
          )}
          {phase === "idle" && !error && !refused && null}
        </CardContent>
      </Card>
    </div>
  );
}

import { useQueryClient } from "@tanstack/react-query";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  useDeleteTranscribeTranscript,
  useRenameTranscribeSpeaker,
  useSaveTranscribeTranscript,
  useTranscribeSettings,
  useTranscribeTranscript,
  useTranscribeTranscripts,
} from "~/api/hooks";
import type { TranscribeTranscript, TranscribeTranscriptInput } from "~/api/types";
import {
  formatClock,
  formatDuration,
  resolveBackend,
  useTauriCredentials,
  useTranscribeStatus,
} from "./state";
import { type ModelStatus, type OutcomeSegment, type ProgressEvent, tauriBridge } from "./tauri";

type BackendChoice = "auto" | "local" | "cloud";

function useElapsed(active: boolean): number {
  const [ms, setMs] = useState(0);
  useEffect(() => {
    if (!active) return;
    const start = Date.now();
    const id = window.setInterval(() => setMs(Date.now() - start), 500);
    return () => window.clearInterval(id);
  }, [active]);
  return ms;
}

function outcomeToInput(
  outcome: {
    backend: "local" | "cloud";
    language: string | null;
    duration_ms: number;
    segments: OutcomeSegment[];
  },
  title: string,
): TranscribeTranscriptInput {
  return {
    title,
    backend: outcome.backend,
    language: outcome.language,
    durationMs: outcome.duration_ms,
    segments: outcome.segments.map((s) => ({
      speaker: s.speaker,
      startMs: s.start_ms,
      endMs: s.end_ms,
      text: s.text,
    })),
  };
}

function BackendSelect({
  id,
  value,
  onChange,
  disabled,
  cloudConfigured,
}: {
  id: string;
  value: BackendChoice;
  onChange: (v: BackendChoice) => void;
  disabled?: boolean;
  cloudConfigured: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{t("modules.transcribe.backend.label")}</Label>
      <Select value={value} onValueChange={(v) => onChange(v as BackendChoice)} disabled={disabled}>
        <SelectTrigger id={id} className="w-56">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">{t("modules.transcribe.backend.auto")}</SelectItem>
          <SelectItem value="local">{t("modules.transcribe.backend.local")}</SelectItem>
          <SelectItem value="cloud" disabled={!cloudConfigured}>
            {t("modules.transcribe.backend.cloud")}
            {!cloudConfigured ? ` — ${t("modules.transcribe.backend.cloudMissing")}` : ""}
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

function RecordCard({ pendingRetry }: { pendingRetry: boolean }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const credentials = useTauriCredentials();
  const settings = useTranscribeSettings(tauriBridge.available);
  const save = useSaveTranscribeTranscript();
  const [recording, setRecording] = useState(false);
  const [backend, setBackend] = useState<BackendChoice>("auto");
  const [phase, setPhase] = useState<ProgressEvent | null>(null);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const elapsed = useElapsed(recording);
  const unlisteners = useRef<UnlistenFn[]>([]);

  useEffect(() => {
    if (!tauriBridge.available) return;
    let cancelled = false;
    void (async () => {
      const off = await tauriBridge.onProgress((p) => {
        setPhase(p);
        setProcessing(true);
      });
      const s = await tauriBridge.status();
      if (s.meeting) setRecording(true);
      if (cancelled) void off();
      else unlisteners.current = [off];
    })();
    return () => {
      cancelled = true;
      unlisteners.current.forEach((u) => void u());
    };
  }, []);

  const cloudConfigured = settings.data?.cloud.configured === true;

  const start = async () => {
    setError(null);
    setSaved(false);
    try {
      const effective = await resolveBackend(backend, cloudConfigured);
      const { bffUrl, token } = await credentials();
      await tauriBridge.start("meeting", effective, bffUrl, token);
      setRecording(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const stop = async () => {
    setPhase(null);
    setProcessing(true);
    setError(null);
    try {
      const outcome = await tauriBridge.stop();
      const title = t("modules.transcribe.record.defaultTitle", {
        date: new Date().toLocaleString(i18n.resolvedLanguage ?? i18n.language),
      });
      await save.mutateAsync(outcomeToInput(outcome, title));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRecording(false);
      setProcessing(false);
      setPhase(null);
      void qc.invalidateQueries({ queryKey: ["transcribe", "status"] });
      void qc.invalidateQueries({ queryKey: ["transcribe", "transcripts"] });
    }
  };

  if (!tauriBridge.available) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("modules.transcribe.record.title")}</CardTitle>
        <CardDescription>{t("modules.transcribe.record.hint")}</CardDescription>
      </CardHeader>
      <CardContent className="stack">
        <div className="row" style={{ alignItems: "end" }}>
          <BackendSelect
            id="transcribe-backend"
            value={backend}
            onChange={setBackend}
            disabled={recording}
            cloudConfigured={cloudConfigured}
          />
          {!recording ? (
            <Button onClick={() => void start()} disabled={pendingRetry || processing}>
              {t("modules.transcribe.record.start")}
            </Button>
          ) : (
            <Button
              variant="filled"
              className="bg-destructive text-destructive-foreground"
              onClick={() => void stop()}
            >
              {t("modules.transcribe.record.stop")} · {formatClock(elapsed)}
            </Button>
          )}
        </div>
        {recording && !processing && (
          <p className="muted">{t("modules.transcribe.record.liveHint")}</p>
        )}
        {processing && phase && (
          <p className="muted">
            {t(`modules.transcribe.progress.${phase.phase}`)}
            {phase.detail ? ` (${phase.detail})` : ""}
          </p>
        )}
        {processing && !phase && (
          <p className="muted">{t("modules.transcribe.progress.transcribing")}</p>
        )}
        {saved && (
          <div className="alert alert--success">{t("modules.transcribe.record.saved")}</div>
        )}
        {error && <div className="alert alert--danger">{error}</div>}
      </CardContent>
    </Card>
  );
}

function PendingRetryCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const credentials = useTauriCredentials();
  const settings = useTranscribeSettings(tauriBridge.available);
  const save = useSaveTranscribeTranscript();
  const [backend, setBackend] = useState<BackendChoice>("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      const effective = await resolveBackend(backend, settings.data?.cloud.configured === true);
      const { bffUrl, token } = await credentials();
      const outcome = await tauriBridge.retry(effective, bffUrl, token);
      if (outcome.kind === "meeting") {
        const title = t("modules.transcribe.record.defaultTitle", {
          date: new Date().toLocaleString(i18n.resolvedLanguage ?? i18n.language),
        });
        await save.mutateAsync(outcomeToInput(outcome, title));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["transcribe", "status"] });
      void qc.invalidateQueries({ queryKey: ["transcribe", "transcripts"] });
    }
  };

  const discard = async () => {
    await tauriBridge.discard();
    void qc.invalidateQueries({ queryKey: ["transcribe", "status"] });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("modules.transcribe.retry.title")}</CardTitle>
        <CardDescription>{t("modules.transcribe.retry.hint")}</CardDescription>
      </CardHeader>
      <CardContent className="stack">
        <div className="row" style={{ alignItems: "end" }}>
          <BackendSelect
            id="transcribe-retry-backend"
            value={backend}
            onChange={setBackend}
            disabled={busy}
            cloudConfigured={settings.data?.cloud.configured === true}
          />
          <Button onClick={() => void retry()} disabled={busy}>
            {busy ? t("modules.transcribe.retry.working") : t("modules.transcribe.retry.retry")}
          </Button>
          <Button variant="outlined" onClick={() => void discard()} disabled={busy}>
            {t("modules.transcribe.retry.discard")}
          </Button>
        </div>
        {error && <div className="alert alert--danger">{error}</div>}
      </CardContent>
    </Card>
  );
}

function formatBytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function ModelsCard() {
  const { t } = useTranslation();
  const [models, setModels] = useState<ModelStatus[] | null>(null);
  const [progress, setProgress] = useState<Record<string, { done: number; total: number | null }>>(
    {},
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setModels(await tauriBridge.modelsStatus());
    } catch {
      setModels(null);
    }
  }, []);

  useEffect(() => {
    if (!tauriBridge.available) return;
    let cancelled = false;
    let off: UnlistenFn | undefined;
    void refresh();
    void tauriBridge
      .onModelProgress((p) => {
        // Downloads run sequentially — only the latest event's model is active.
        if (!cancelled) setProgress({ [p.id]: { done: p.done, total: p.total } });
      })
      .then((u) => {
        if (cancelled) void u();
        else off = u;
      });
    return () => {
      cancelled = true;
      if (off) void off();
    };
  }, [refresh]);

  if (!tauriBridge.available || models === null) return null;

  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      setModels(await tauriBridge.modelsDownload());
      setProgress({});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("modules.transcribe.models.title")}</CardTitle>
        <CardDescription>{t("modules.transcribe.models.hint")}</CardDescription>
      </CardHeader>
      <CardContent className="stack">
        {models.map((m) => {
          const p = progress[m.id];
          // `models` is a snapshot taken before the download started — live
          // progress events are the source of truth for the downloading state.
          const downloading = m.state === "downloading" || (p !== undefined && m.state !== "ready");
          const pct =
            p?.total && p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : null;
          return (
            <div key={m.id} className="status-item">
              <div className="grow">
                <div>{t(`modules.transcribe.models.${m.id}`)}</div>
                <div className="muted">
                  {m.state === "ready" && t("modules.transcribe.models.ready")}
                  {m.state === "missing" && !downloading && t("modules.transcribe.models.missing")}
                  {downloading &&
                    (pct !== null
                      ? `${pct}% · ${formatBytes(p?.done ?? 0)} / ${formatBytes(p?.total ?? 0)}`
                      : `${formatBytes(p?.done ?? 0)} downloaded`)}
                  {m.state === "error" && (m.error ?? t("modules.transcribe.models.error"))}
                </div>
                {downloading && (
                  <Progress
                    className="mt-1"
                    value={pct ?? undefined}
                    indeterminate={pct === null}
                  />
                )}
              </div>
              {!downloading && m.state !== "ready" && (
                <Button
                  variant="outlined"
                  size="sm"
                  onClick={() => void download()}
                  disabled={busy}
                >
                  {t("modules.transcribe.models.download")}
                </Button>
              )}
            </div>
          );
        })}
        {models.some((m) => m.state !== "ready") && !busy && (
          <div>
            <Button onClick={() => void download()}>
              {t("modules.transcribe.models.downloadAll")}
            </Button>
          </div>
        )}
        {error && <div className="alert alert--danger">{error}</div>}
      </CardContent>
    </Card>
  );
}

/** Click-to-edit speaker label: commits on Enter/blur, cancels on Escape. */
function SpeakerLabel({ transcriptId, speaker }: { transcriptId: number; speaker: string }) {
  const { t } = useTranslation();
  const rename = useRenameTranscribeSpeaker();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(speaker);

  if (!editing) {
    return (
      <button
        type="button"
        className="muted"
        style={{ font: "inherit", padding: 0, textDecoration: "underline dotted" }}
        title={t("modules.transcribe.list.renameSpeaker")}
        onClick={() => {
          setValue(speaker);
          setEditing(true);
        }}
      >
        {speaker}
      </button>
    );
  }

  const commit = () => {
    const next = value.trim();
    setEditing(false);
    if (next !== speaker) {
      rename.mutate({ id: transcriptId, from: speaker, to: next || null });
    }
  };

  return (
    <Input
      autoFocus
      value={value}
      placeholder={t("modules.transcribe.list.speakerName")}
      className="h-6 w-36 px-1 text-xs"
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setEditing(false);
      }}
    />
  );
}

function TranscriptDetail({ id, onBack }: { id: number; onBack: () => void }) {
  const { t } = useTranslation();
  const detail = useTranscribeTranscript(id);
  const del = useDeleteTranscribeTranscript();
  const d = detail.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{d?.transcript.title ?? "…"}</CardTitle>
        <CardDescription>
          {d && (
            <>
              {new Date(d.transcript.createdAt).toLocaleString()} ·{" "}
              {formatDuration(d.transcript.durationMs)} ·{" "}
              {t(`modules.transcribe.backend.${d.transcript.backend}`)}
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="stack">
        <div className="row">
          <Button variant="outlined" size="sm" onClick={onBack}>
            {t("modules.transcribe.list.back")}
          </Button>
          <Button
            variant="filled"
            className="bg-destructive text-destructive-foreground ml-auto"
            size="sm"
            onClick={() => del.mutate(id, { onSuccess: onBack })}
            disabled={del.isPending}
          >
            {t("modules.transcribe.list.delete")}
          </Button>
        </div>
        {detail.isPending && <p className="muted">{t("common.loading")}</p>}
        {(d?.segments ?? []).map((s) => (
          <div key={s.id} className="status-item" style={{ alignItems: "start" }}>
            <div className="grow">
              <div className="muted" style={{ fontSize: "0.85em" }}>
                {s.speaker ? (
                  <SpeakerLabel transcriptId={id} speaker={s.speaker} />
                ) : (
                  t("modules.transcribe.list.unknownSpeaker")
                )}{" "}
                · {formatClock(s.startMs)}–{formatClock(s.endMs)}
              </div>
              <div>{s.text}</div>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function TranscriptList({ onOpen }: { onOpen: (id: number) => void }) {
  const { t } = useTranslation();
  const list = useTranscribeTranscripts(tauriBridge.available);
  const items = list.data ?? [];

  if (list.isPending) return <p className="muted">{t("common.loading")}</p>;
  if (!items.length) return <p className="muted">{t("modules.transcribe.list.empty")}</p>;
  return (
    <div className="stack">
      {items.map((tr: TranscribeTranscript) => (
        <Card key={tr.id}>
          <button type="button" className="w-full text-left" onClick={() => onOpen(tr.id)}>
            <CardHeader>
              <CardTitle className="text-base">{tr.title}</CardTitle>
              <CardDescription>
                {new Date(tr.createdAt).toLocaleString()} · {formatDuration(tr.durationMs)} ·{" "}
                {tr.speakerCount} {t("modules.transcribe.list.speakers")} ·{" "}
                {t(`modules.transcribe.backend.${tr.backend}`)}
              </CardDescription>
            </CardHeader>
          </button>
        </Card>
      ))}
    </div>
  );
}

export function TranscribePage() {
  const { t } = useTranslation();
  const status = useTranscribeStatus();
  const [openId, setOpenId] = useState<number | null>(null);

  return (
    <div className="stack">
      <h1>{t("modules.transcribe.title")}</h1>
      <p className="muted">{t("modules.transcribe.intro")}</p>
      {status.data?.pending_retry && <PendingRetryCard />}
      <RecordCard pendingRetry={status.data?.pending_retry === true} />
      <ModelsCard />
      <h2>{t("modules.transcribe.list.title")}</h2>
      {openId === null ? (
        <TranscriptList onOpen={setOpenId} />
      ) : (
        <TranscriptDetail id={openId} onBack={() => setOpenId(null)} />
      )}
    </div>
  );
}

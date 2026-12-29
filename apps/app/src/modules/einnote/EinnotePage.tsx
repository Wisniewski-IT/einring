import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiError } from "~/api/client";
import {
  useConnectorStatus,
  useEinnoteMutations,
  useEinnoteNote,
  useEinnoteNotes,
  useEinnoteSources,
  useModuleRegistry,
} from "~/api/hooks";
import type { EinnoteNote, EinnoteSource, EinnoteTemplate } from "~/api/types";
import { ConnectorPage } from "~/components/ConnectorPage";
import { ConflictDialog } from "./ConflictDialog";
import { MarkdownFilePicker } from "./MarkdownFilePicker";
import { NoteEditor } from "./NoteEditor";
import { SourceForm } from "./SourceForm";
import { MirrorWriteQueue } from "./writeQueue";

type NoteBackend = EinnoteSource["backend"];

function templateKey(template: EinnoteTemplate): string {
  return template.backend === "gitlab"
    ? `gitlab:${template.projectPath}:${template.branch}`
    : `github:${template.owner}/${template.repo}:${template.branch}`;
}

function templateLabel(template: EinnoteTemplate): string {
  if (template.label) return template.label;
  return template.backend === "gitlab"
    ? `${template.projectPath} (${template.branch})`
    : `${template.owner}/${template.repo} (${template.branch})`;
}

export function EinnotePage() {
  const { t } = useTranslation();
  const registry = useModuleRegistry();
  const backendEnabled = useMemo(() => {
    const ids = new Set((registry.data?.modules ?? []).map((m) => m.id));
    return { github: ids.has("github"), gitlab: ids.has("gitlab") };
  }, [registry.data]);
  const github = useConnectorStatus("github", backendEnabled.github);
  const gitlab = useConnectorStatus("gitlab", backendEnabled.gitlab);
  const connectedFor = (backend: NoteBackend) =>
    backend === "gitlab" ? gitlab.data?.connected === true : github.data?.connected === true;
  const connected = connectedFor("github") || connectedFor("gitlab");
  const sources = useEinnoteSources();
  const notes = useEinnoteNotes();
  const mutations = useEinnoteMutations();
  const [selectedSource, setSelectedSource] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [selectedNote, setSelectedNote] = useState<string | null>(null);
  const noteQuery = useEinnoteNote(selectedNote);
  const [error, setError] = useState<string | null>(null);
  const opened = useRef(false);
  const writeQueueRef = useRef<{ noteId: string; queue: MirrorWriteQueue } | null>(null);

  useEffect(() => {
    if (!opened.current && connected && (sources.data?.sources.length ?? 0) > 0) {
      opened.current = true;
      mutations.syncAll.mutate();
    }
  }, [connected, sources.data?.sources.length, mutations.syncAll.mutate]);

  if (
    registry.isPending ||
    (backendEnabled.github && github.isPending) ||
    (backendEnabled.gitlab && gitlab.isPending)
  )
    return <p className="muted">{t("common.loading")}</p>;

  const backendOf = (sourceId: string): NoteBackend =>
    (sources.data?.sources ?? []).find((s) => s.id === sourceId)?.backend === "gitlab"
      ? "gitlab"
      : "github";
  const writable = (sourceId: string) => connectedFor(backendOf(sourceId));

  const selectError = (err: unknown) => {
    setError(
      err instanceof ApiError
        ? `${t("modules.einnote.apiError")} ${err.status}`
        : t("modules.einnote.apiError"),
    );
  };

  const queueFor = (note: EinnoteNote) => {
    if (writeQueueRef.current?.noteId !== note.id) {
      writeQueueRef.current = {
        noteId: note.id,
        queue: new MirrorWriteQueue(async (content, mirrorRev) => {
          const res = await mutations.writeNote.mutateAsync({ id: note.id, content, mirrorRev });
          return res.note.mirrorRev;
        }),
      };
    }
    return writeQueueRef.current.queue;
  };

  const flushActiveQueue = async () => {
    const note = noteQuery.data?.note;
    const active = writeQueueRef.current;
    if (!note || active?.noteId !== note.id) return true;
    try {
      await active.queue.flush();
    } catch (err) {
      selectError(err);
      return false;
    }
    return !active.queue.error;
  };

  const closeEditor = async () => {
    const note = noteQuery.data?.note;
    const flushOk = await flushActiveQueue();
    setSelectedNote(null);
    if (note && flushOk && writable(note.sourceId)) {
      mutations.syncSource.mutate(note.sourceId, { onError: selectError });
    }
  };

  const syncAllAfterFlush = () => {
    void (async () => {
      if (await flushActiveQueue()) {
        mutations.syncAll.mutate(undefined, { onError: selectError });
      }
    })();
  };

  const onUserChange = (content: string) => {
    const note = noteQuery.data?.note;
    if (!note || !writable(note.sourceId)) return;
    void queueFor(note).enqueue(content, note.mirrorRev).catch(selectError);
  };

  const activeWriteFailed = (() => {
    const note = noteQuery.data?.note;
    const active = writeQueueRef.current;
    return note !== undefined && active?.noteId === note.id && active.queue.error;
  })();

  return (
    <div className="stack">
      <div className="row einhub-header">
        <h2 className="text-lg">{t("modules.einnote.title")}</h2>
        <Button
          variant="outlined"
          disabled={!connected || mutations.syncAll.isPending}
          onClick={syncAllAfterFlush}
        >
          {mutations.syncAll.isPending ? t("modules.einnote.syncing") : t("modules.einnote.sync")}
        </Button>
      </div>
      <p className="muted">{t("modules.einnote.intro")}</p>
      {!connected ? (
        <Card>
          <CardHeader>
            <CardTitle>{t("modules.einnote.connectRequired")}</CardTitle>
          </CardHeader>
          <CardContent className="stack">
            {backendEnabled.github || !backendEnabled.gitlab ? (
              <ConnectorPage service="github" />
            ) : null}
            {backendEnabled.gitlab ? <ConnectorPage service="gitlab" /> : null}
          </CardContent>
        </Card>
      ) : null}
      {error ? <p className="alert alert--danger">{error}</p> : null}
      {activeWriteFailed ? (
        <p className="alert alert--danger">{t("modules.einnote.writeError")}</p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t("modules.einnote.sources")}</CardTitle>
          <CardDescription>{t("modules.einnote.sourcesIntro")}</CardDescription>
        </CardHeader>
        <CardContent className="stack">
          {(["github", "gitlab"] as const).map((backend) =>
            connectedFor(backend) ? (
              <SourceForm
                key={backend}
                backend={backend}
                pending={mutations.createSource.isPending}
                onSubmit={(input) => mutations.createSource.mutate(input, { onError: selectError })}
              />
            ) : null,
          )}
          {(connected ? (sources.data?.templates ?? []) : [])
            .map((template, index) => ({ template, index }))
            .filter(({ template }) =>
              connectedFor(template.backend === "gitlab" ? "gitlab" : "github"),
            )
            .map(({ template, index }) => (
              <div className="row" key={templateKey(template)}>
                <span>{templateLabel(template)}</span>
                <Button
                  variant="outlined"
                  size="sm"
                  disabled={mutations.adoptTemplate.isPending}
                  onClick={() => mutations.adoptTemplate.mutate(index, { onError: selectError })}
                >
                  {t("modules.einnote.adopt")}
                </Button>
              </div>
            ))}
          {(sources.data?.sources ?? []).map((source) => (
            <div className="row" key={source.id}>
              <span>
                {t(`modules.einnote.backend_${source.backend}`)} · {source.owner}/{source.repo} ·{" "}
                {source.branch}
              </span>
              {source.lastSyncError ? (
                <span className="alert alert--danger">{source.lastSyncError}</span>
              ) : null}
              <Button
                variant="outlined"
                size="sm"
                disabled={!writable(source.id)}
                onClick={() => setSelectedSource(selectedSource === source.id ? null : source.id)}
              >
                {t("modules.einnote.browse")}
              </Button>
              <Button
                variant="outlined"
                size="sm"
                disabled={!writable(source.id) || mutations.syncSource.isPending}
                onClick={() => mutations.syncSource.mutate(source.id, { onError: selectError })}
              >
                {t("modules.einnote.sync")}
              </Button>
              {confirmRemove === source.id ? (
                <>
                  <span className="alert alert--danger">
                    {t("modules.einnote.removeSourceWarning")}
                  </span>
                  <Button
                    variant="filled"
                    size="sm"
                    className="bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90"
                    disabled={mutations.deleteSource.isPending}
                    onClick={() =>
                      mutations.deleteSource.mutate(source.id, {
                        onError: selectError,
                        onSuccess: () => setConfirmRemove(null),
                      })
                    }
                  >
                    {t("modules.einnote.confirmRemoveSource")}
                  </Button>
                  <Button variant="text" size="sm" onClick={() => setConfirmRemove(null)}>
                    {t("modules.einnote.cancelRemove")}
                  </Button>
                </>
              ) : (
                <Button variant="text" size="sm" onClick={() => setConfirmRemove(source.id)}>
                  {t("modules.einnote.removeSource")}
                </Button>
              )}
            </div>
          ))}
          {selectedSource && writable(selectedSource) ? (
            <MarkdownFilePicker
              sourceId={selectedSource}
              pending={mutations.registerNote.isPending}
              onRegister={(path) =>
                mutations.registerNote.mutate(
                  { sourceId: selectedSource, path },
                  { onError: selectError },
                )
              }
            />
          ) : null}
        </CardContent>
      </Card>

      <div className="stack">
        <h3 className="text-base">{t("modules.einnote.notes")}</h3>
        {notes.data?.notes.length ? (
          notes.data.notes.map((note) => (
            <Card key={note.id}>
              <CardHeader>
                <CardTitle className="text-base">{note.path}</CardTitle>
                <CardDescription>{t(`modules.einnote.state_${note.syncState}`)}</CardDescription>
              </CardHeader>
              <CardContent className="row">
                <Button variant="outlined" size="sm" onClick={() => setSelectedNote(note.id)}>
                  {t("modules.einnote.openNote")}
                </Button>
                {note.conflicted ? (
                  <span className="alert alert--danger">{t("modules.einnote.conflicted")}</span>
                ) : null}
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => mutations.unregisterNote.mutate(note.id, { onError: selectError })}
                >
                  {t("modules.einnote.unregister")}
                </Button>
              </CardContent>
            </Card>
          ))
        ) : (
          <p className="muted">{t("modules.einnote.empty")}</p>
        )}
      </div>

      {noteQuery.data?.note ? (
        <>
          {noteQuery.data.conflict ? (
            <ConflictDialog
              note={noteQuery.data.note}
              conflict={noteQuery.data.conflict}
              pending={mutations.resolveConflict.isPending}
              onResolve={(resolution) =>
                void (async () => {
                  if (!(await flushActiveQueue())) return;
                  mutations.resolveConflict.mutate(
                    { id: noteQuery.data.note.id, resolution },
                    {
                      onError: selectError,
                      onSuccess: (res) => {
                        if (
                          resolution !== "local" &&
                          writeQueueRef.current?.noteId === res.note.id
                        ) {
                          writeQueueRef.current.queue.reset(res.note.mirrorRev);
                        }
                      },
                    },
                  );
                })()
              }
            />
          ) : null}
          <NoteEditor
            note={noteQuery.data.note}
            readOnly={
              !writable(noteQuery.data.note.sourceId) ||
              noteQuery.data.note.syncState === "missing_upstream"
            }
            onUserChange={onUserChange}
            onClose={() => void closeEditor()}
          />
        </>
      ) : null}
    </div>
  );
}

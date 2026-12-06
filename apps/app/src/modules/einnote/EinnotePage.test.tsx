import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EinnoteNote, EinnoteSource } from "~/api/types";
import i18n from "~/i18n";
import { ConflictDialog } from "./ConflictDialog";
import { EinnotePage } from "./EinnotePage";

const mocks = vi.hoisted(() => ({
  github: {} as { data?: { connected: boolean }; isPending: boolean },
  sources: {} as { data?: { sources: EinnoteSource[]; templates: unknown[] } },
  notes: {} as { data?: { notes: EinnoteNote[] } },
  noteQuery: {} as { data?: { note: EinnoteNote; conflict: null } },
  mutations: {} as Record<
    | "createSource"
    | "adoptTemplate"
    | "deleteSource"
    | "registerNote"
    | "unregisterNote"
    | "writeNote"
    | "syncAll"
    | "syncSource"
    | "resolveConflict",
    { mutate: ReturnType<typeof vi.fn>; mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean }
  >,
  editorProps: null as null | {
    readOnly: boolean;
    onUserChange: (content: string) => void;
    onClose: () => void;
  },
}));

vi.mock("~/api/hooks", () => ({
  useConnectorStatus: () => mocks.github,
  useEinnoteSources: () => mocks.sources,
  useEinnoteNotes: () => mocks.notes,
  useEinnoteNote: () => mocks.noteQuery,
  useEinnoteMutations: () => mocks.mutations,
}));

vi.mock("~/components/ConnectorPage", () => ({
  ConnectorPage: () => <div>connector-required</div>,
  connectorSettings: () => null,
}));

vi.mock("./NoteEditor", () => ({
  NoteEditor: (props: {
    readOnly: boolean;
    onUserChange: (content: string) => void;
    onClose: () => void;
  }) => {
    mocks.editorProps = props;
    return <div>note-editor</div>;
  },
}));

const source: EinnoteSource = {
  id: "source-1",
  backend: "github",
  owner: "o",
  repo: "r",
  branch: "main",
  lastSyncAt: null,
  lastSyncError: null,
  lastCommitSha: null,
};

const note: EinnoteNote = {
  id: "note-1",
  sourceId: source.id,
  path: "notes/a.md",
  mirrorContent: "alpha\n",
  mirrorRev: 1,
  mirrorUpdatedAt: "2026-01-01T00:00:00Z",
  syncState: "synced",
  conflicted: false,
};

function mutation() {
  return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.github = { data: { connected: true }, isPending: false };
  mocks.sources = { data: { sources: [source], templates: [] } };
  mocks.notes = { data: { notes: [note] } };
  mocks.noteQuery = { data: { note, conflict: null } };
  mocks.editorProps = null;
  mocks.mutations = {
    createSource: mutation(),
    adoptTemplate: mutation(),
    deleteSource: mutation(),
    registerNote: mutation(),
    unregisterNote: mutation(),
    writeNote: mutation(),
    syncAll: mutation(),
    syncSource: mutation(),
    resolveConflict: mutation(),
  };
});

describe("EinnotePage", () => {
  it("keeps mirror notes visible read-only when GitHub is disconnected and does not sync", async () => {
    mocks.github = { data: { connected: false }, isPending: false };
    render(<EinnotePage />);
    expect(
      screen.getByText(/Connect GitHub to manage sources and synchronize/),
    ).toBeInTheDocument();
    expect(screen.getByText("connector-required")).toBeInTheDocument();
    expect(mocks.mutations.syncAll.mutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(mocks.editorProps).not.toBeNull());
    expect(mocks.editorProps?.readOnly).toBe(true);
  });

  it("triggers one coalesced module-open sync when connected sources exist", async () => {
    render(<EinnotePage />);
    await waitFor(() => expect(mocks.mutations.syncAll.mutate).toHaveBeenCalledTimes(1));
  });

  it("runs manual sync from the module action", async () => {
    render(<EinnotePage />);
    await waitFor(() => expect(mocks.mutations.syncAll.mutate).toHaveBeenCalledTimes(1));
    const [syncButton] = screen.getAllByRole("button", { name: "Sync" });
    if (!syncButton) throw new Error("missing sync button");
    fireEvent.click(syncButton);
    await waitFor(() => expect(mocks.mutations.syncAll.mutate).toHaveBeenCalledTimes(2));
  });

  it("flushes the newest mirror write before close-triggered sync", async () => {
    let finishWrite!: (value: { note: EinnoteNote }) => void;
    mocks.mutations.writeNote.mutateAsync.mockImplementation(
      () =>
        new Promise<{ note: EinnoteNote }>((resolve) => {
          finishWrite = resolve;
        }),
    );
    render(<EinnotePage />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(mocks.editorProps).not.toBeNull());

    act(() => mocks.editorProps?.onUserChange("alpha edited\n"));
    expect(mocks.mutations.writeNote.mutateAsync).toHaveBeenCalledWith({
      id: note.id,
      content: "alpha edited\n",
      mirrorRev: 1,
    });
    act(() => mocks.editorProps?.onClose());
    expect(mocks.mutations.syncSource.mutate).not.toHaveBeenCalled();

    finishWrite({ note: { ...note, mirrorRev: 2 } });
    await waitFor(() =>
      expect(mocks.mutations.syncSource.mutate).toHaveBeenCalledWith(source.id, expect.anything()),
    );
  });
});

describe("ConflictDialog", () => {
  const conflict = {
    baseBlobSha: "base",
    remoteBlobSha: "remote",
    remoteContent: "remote\n",
    detectedAt: "2026-01-01T00:00:00Z",
  };

  it("offers local and preserve-both actions directly", () => {
    const onResolve = vi.fn();
    render(
      <ConflictDialog note={note} conflict={conflict} onResolve={onResolve} pending={false} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep local" }));
    expect(onResolve).toHaveBeenCalledWith("local");
    fireEvent.click(screen.getByRole("button", { name: "Preserve both" }));
    expect(onResolve).toHaveBeenCalledWith("both");
  });

  it("requires explicit confirmation before discarding the local version", () => {
    const onResolve = vi.fn();
    render(
      <ConflictDialog note={note} conflict={conflict} onResolve={onResolve} pending={false} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use remote" }));
    expect(onResolve).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm discard" }));
    expect(onResolve).toHaveBeenCalledWith("remote");
  });
});

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { EinnoteNote, EinnoteRepo, EinnoteSource } from "~/api/types";
import i18n from "~/i18n";
import { ConflictDialog } from "./ConflictDialog";
import { EinnotePage } from "./EinnotePage";

const mocks = vi.hoisted(() => ({
  github: {} as { data?: { connected: boolean }; isPending: boolean },
  gitlab: {} as { data?: { connected: boolean }; isPending: boolean },
  registry: {} as { data?: { modules: { id: string }[] }; isPending: boolean },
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
  repos: {} as {
    data?: { repos: EinnoteRepo[]; truncated: boolean };
    isPending: boolean;
    isError: boolean;
  },
  branches: {} as {
    data?: { branches: string[]; truncated: boolean };
    isPending: boolean;
    isError: boolean;
  },
}));

// jsdom cannot drive radix Select primitives (portals, pointer capture, aria-hidden
// cleanup); the contract logic under test lives in SourceForm, so the primitive is
// replaced by a native <select> harness preserving value/onValueChange/disabled semantics.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  type Item = { value: string; label: React.ReactNode };
  function walk(
    node: React.ReactNode,
    items: Item[],
    triggerProps: { ariaLabel?: string; className?: string },
  ) {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement(child)) return;
      const props = child.props as {
        value?: string;
        children?: React.ReactNode;
        "aria-label"?: string;
      };
      if (typeof props.value === "string")
        items.push({ value: props.value, label: props.children });
      else if (typeof props["aria-label"] === "string")
        triggerProps.ariaLabel = props["aria-label"];
      walk(props.children, items, triggerProps);
    });
  }
  return {
    Select: ({
      value,
      onValueChange,
      disabled,
      children,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      disabled?: boolean;
      children: React.ReactNode;
    }) => {
      const items: Item[] = [];
      const triggerProps: { ariaLabel?: string } = {};
      walk(children, items, triggerProps);
      return (
        <select
          aria-label={triggerProps.ariaLabel}
          value={value ?? ""}
          disabled={disabled}
          onChange={(e) => onValueChange?.(e.target.value)}
        >
          <option value="" disabled>
            {triggerProps.ariaLabel}
          </option>
          {items.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      );
    },
    SelectTrigger: () => null,
    SelectContent: () => null,
    SelectItem: () => null,
    SelectValue: () => null,
  };
});

vi.mock("~/api/hooks", () => ({
  useModuleRegistry: () => mocks.registry,
  useConnectorStatus: (service: string) => (service === "gitlab" ? mocks.gitlab : mocks.github),
  useEinnoteSources: () => mocks.sources,
  useEinnoteNotes: () => mocks.notes,
  useEinnoteNote: () => mocks.noteQuery,
  useEinnoteRepos: () => mocks.repos,
  useEinnoteBranches: () => mocks.branches,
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
  instanceUrl: null,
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
  ttsLanguage: null,
  conflicted: false,
};

function mutation() {
  return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.registry = { data: { modules: [{ id: "github" }] }, isPending: false };
  mocks.github = { data: { connected: true }, isPending: false };
  mocks.gitlab = { data: { connected: false }, isPending: false };
  mocks.sources = { data: { sources: [source], templates: [] } };
  mocks.notes = { data: { notes: [note] } };
  mocks.noteQuery = { data: { note, conflict: null } };
  mocks.repos = {
    data: {
      repos: [
        { owner: "o", name: "r", fullName: "o/r", defaultBranch: "main", private: false },
        { owner: "o", name: "z", fullName: "o/z", defaultBranch: "develop", private: true },
      ],
      truncated: false,
    },
    isPending: false,
    isError: false,
  };
  mocks.branches = {
    data: { branches: ["main", "dev"], truncated: false },
    isPending: false,
    isError: false,
  };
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
      screen.getByText(/Connect GitHub or GitLab to manage sources and synchronize/),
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

describe("source removal confirmation", () => {
  it("requires explicit confirmation before deleting a source", () => {
    render(<EinnotePage />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(mocks.mutations.deleteSource.mutate).not.toHaveBeenCalled();
    expect(
      screen.getByText(/deletes all its notes, mirror content and unsynchronized changes/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove permanently" }));
    expect(mocks.mutations.deleteSource.mutate).toHaveBeenCalledWith(source.id, expect.anything());
  });

  it("cancel leaves the source untouched", () => {
    render(<EinnotePage />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.mutations.deleteSource.mutate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Remove permanently" })).toBeNull();
  });
});

describe("SourceForm connection picker", () => {
  it("submits owner/repo/branch from the connection selection with the default branch", async () => {
    render(<EinnotePage />);
    fireEvent.change(screen.getByRole("combobox", { name: "Select repository" }), {
      target: { value: "o/z" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add source" }));
    expect(mocks.mutations.createSource.mutate).toHaveBeenCalledWith(
      { backend: "github", owner: "o", repo: "z", branch: "develop" },
      expect.anything(),
    );
  });

  it("lets the user override the branch from the connection branch list", async () => {
    render(<EinnotePage />);
    fireEvent.change(screen.getByRole("combobox", { name: "Select repository" }), {
      target: { value: "o/r" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Select branch" }), {
      target: { value: "dev" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add source" }));
    expect(mocks.mutations.createSource.mutate).toHaveBeenCalledWith(
      { backend: "github", owner: "o", repo: "r", branch: "dev" },
      expect.anything(),
    );
  });

  it("keeps manual entry as a fallback producing the same contract", async () => {
    const user = userEvent.setup();
    render(<EinnotePage />);
    await user.click(screen.getByRole("button", { name: "Enter manually" }));
    await user.type(screen.getByLabelText("Owner"), "manual-o");
    await user.type(screen.getByLabelText("Repository"), "manual-r");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    expect(mocks.mutations.createSource.mutate).toHaveBeenCalledWith(
      { backend: "github", owner: "manual-o", repo: "manual-r", branch: "main" },
      expect.anything(),
    );
  });

  it("surfaces a localized listing error without exposing credentials", async () => {
    mocks.repos = { data: undefined, isPending: false, isError: true };
    render(<EinnotePage />);
    expect(screen.getByText("Repositories or branches could not be listed.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("token");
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

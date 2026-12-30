import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { ApiError } from "~/api/client";
import type { TableNode, TablesApplication, TableView } from "~/api/types";
import i18n from "~/i18n";
import { AufmassPage } from "./AufmassPage";
import {
  addRowLabel,
  baseOf,
  displayTitle,
  editorOf,
  formatDateTime,
  groupOf,
  isChecked,
  itemKindOf,
  statusOf,
} from "./utils";

// jsdom lacks ResizeObserver; NodeGrid measures table overflow in a layout effect.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
// Deterministic frame for the deferred grid mount.
vi.stubGlobal(
  "requestAnimationFrame",
  (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
);
vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

const mocks = vi.hoisted(() => ({
  connection: {} as {
    data?: { status: string; loginName?: string };
    isPending: boolean;
    isError: boolean;
  },
  app: {} as {
    data?: TablesApplication;
    isPending: boolean;
    isError: boolean;
    error?: unknown;
    refetch: () => Promise<unknown>;
  },
  view: {} as {
    data?: TableView;
    isPending: boolean;
    isError: boolean;
    error?: unknown;
    refetch: () => Promise<unknown>;
  },
  nodes: [] as (TableNode | null)[],
  addRow: { mutate: vi.fn(), isPending: false, isError: false, error: undefined as unknown },
  patchRow: {
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    error: undefined as unknown,
    variables: undefined as unknown,
  },
  deleteRow: { mutate: vi.fn(), isPending: false, isError: false, error: undefined as unknown },
}));

vi.mock("~/api/hooks", () => ({
  useNextcloudConnection: () => mocks.connection,
  useAufmassApplication: () => mocks.app,
  useAufmassNode: (n: TableNode | null) => {
    mocks.nodes.push(n);
    return mocks.view;
  },
  useAufmassAddRow: () => mocks.addRow,
  useAufmassPatchRow: () => mocks.patchRow,
  useAufmassDeleteRow: () => mocks.deleteRow,
}));

// The gate's own behavior (connect flow, disconnect) is out of scope here.
vi.mock("~/components/NextcloudGate", () => ({
  NextcloudGate: ({ children }: { children: ReactNode }) => children,
}));

const TABLE_VENTILE: TableNode = { type: "table", id: 1, title: "Ventile" };
const VIEW_VENTILE_PLAN: TableNode = { type: "view", id: 2, title: "Ventile_plan" };
const VIEW_VENTILE_MONTEUR: TableNode = { type: "view", id: 3, title: "Ventile_monteur" };
const TABLE_KABEL: TableNode = { type: "table", id: 4, title: "Kabel" };
const VIEW_KABEL_MONTEUR: TableNode = { type: "view", id: 5, title: "Kabel_monteur" };

const APP: TablesApplication = {
  name: "Aufmaß",
  nodes: [TABLE_VENTILE, VIEW_VENTILE_PLAN, VIEW_VENTILE_MONTEUR, TABLE_KABEL, VIEW_KABEL_MONTEUR],
  roles: ["monteur"],
};

const VIEW: TableView = {
  kind: "view",
  id: 3,
  title: "Ventile_monteur",
  columns: [
    { id: 1, title: "Pos.Nr.", type: "text" },
    { id: 2, title: "Bezeichnung", type: "text" },
    { id: 3, title: "Anz", type: "number" },
    { id: 4, title: "Done", type: "selection", subtype: "check" },
  ],
  allColumns: [
    { id: 1, title: "Pos.Nr.", type: "text", mandatory: true },
    { id: 2, title: "Bezeichnung", type: "text" },
  ],
  rows: [
    {
      id: 10,
      cells: { "1": "01.01", "2": "Ventil A", "3": 5, "4": true },
      lastEditByDisplayName: "Frodo",
    },
    { id: 11, cells: { "1": "01.02", "2": "Ventil B", "3": 2, "4": false } },
  ],
};

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  localStorage.clear();
  mocks.nodes.length = 0;
  mocks.connection = {
    data: { status: "connected", loginName: "frodo" },
    isPending: false,
    isError: false,
  };
  mocks.app = { data: APP, isPending: false, isError: false, refetch: vi.fn() };
  mocks.view = { data: VIEW, isPending: false, isError: false, refetch: vi.fn() };
  mocks.addRow = { mutate: vi.fn(), isPending: false, isError: false, error: undefined };
  mocks.patchRow = {
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    error: undefined,
    variables: undefined,
  };
  mocks.deleteRow = { mutate: vi.fn(), isPending: false, isError: false, error: undefined };
});

describe("aufmass helpers", () => {
  it("groupOf parses _ and - group suffixes", () => {
    expect(groupOf("Kanal_gf")).toBe("gf");
    expect(groupOf("Kanal-monteur")).toBe("monteur");
    expect(groupOf("Kanal")).toBeUndefined();
  });

  it("baseOf strips the group suffix only", () => {
    expect(baseOf("Kanal_abrechnung")).toBe("Kanal");
    expect(baseOf("Ventile")).toBe("Ventile");
    expect(baseOf("EG-LV-Kanal_gf")).toBe("EG-LV-Kanal");
  });

  it("itemKindOf maps the last base segment", () => {
    expect(itemKindOf("EG-Kanal_monteur")).toBe("kanal");
    expect(itemKindOf("Rohrleitung_plan")).toBe("rohr");
    expect(itemKindOf("Bauelement_gf")).toBe("bauelement");
    expect(itemKindOf("Ventile")).toBeNull();
  });

  it("isChecked accepts the Tables truthy shapes only", () => {
    expect(isChecked(true)).toBe(true);
    expect(isChecked(1)).toBe(true);
    expect(isChecked("true")).toBe(true);
    expect(isChecked(false)).toBe(false);
    expect(isChecked("yes")).toBe(false);
    expect(isChecked(null)).toBe(false);
  });

  it("statusOf reads ApiError status, else '?'", () => {
    expect(statusOf(new ApiError(424, null))).toBe(424);
    expect(statusOf(new Error("x"))).toBe("?");
  });

  it("displayTitle translates computed/Restmenge, keeps the rest", () => {
    expect(displayTitle(i18n.t, { id: 1, title: "Restmenge", type: "number" })).toBe("Rest");
    expect(displayTitle(i18n.t, { id: 2, title: "Anz", type: "number" })).toBe("Anz");
    expect(
      displayTitle(i18n.t, { id: 3, title: "Synthetic", type: "number", computed: true }),
    ).toBe("Synthetic");
  });

  it("addRowLabel is item-specific when the kind is known", () => {
    expect(addRowLabel(i18n.t, "Kanal_monteur")).toBe("Add duct");
    expect(addRowLabel(i18n.t, "Ventile")).toBe("Add row");
  });

  it("editorOf prefers last editor, then creator", () => {
    expect(editorOf({ id: 1, cells: {}, lastEditByDisplayName: "Bob" })).toBe("Bob");
    expect(editorOf({ id: 2, cells: {}, createdBy: "alice" })).toBe("alice");
    expect(editorOf({ id: 3, cells: {} })).toBe("");
  });

  it("formatDateTime formats ISO or passes garbage through", () => {
    expect(formatDateTime("bogus")).toBe("bogus");
    expect(formatDateTime("2026-03-04T15:07:00Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});

describe("AufmassPage", () => {
  it("shows the loading state while the application is pending", () => {
    mocks.app = { isPending: true, isError: false, refetch: vi.fn() };
    render(<AufmassPage />);
    expect(screen.getByText("Loading aufmass…")).toBeInTheDocument();
  });

  it("shows the error alert with status and retries on click", async () => {
    mocks.app = {
      isPending: false,
      isError: true,
      error: new ApiError(502, null),
      refetch: vi.fn(),
    };
    render(<AufmassPage />);
    expect(screen.getByText(/could not be loaded \(502\)/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mocks.app.refetch).toHaveBeenCalled();
  });

  it("reports an application without nodes", () => {
    mocks.app = {
      data: { name: "Aufmaß", nodes: [] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    };
    render(<AufmassPage />);
    expect(screen.getByText("This application has no views or tables.")).toBeInTheDocument();
  });

  it("auto-opens the assigned role view of the first base", async () => {
    render(<AufmassPage />);
    await waitFor(() => expect(mocks.nodes.at(-1)?.title).toBe("Ventile_monteur"));
  });

  it("switches bases to the same role view", async () => {
    render(<AufmassPage />);
    await waitFor(() => expect(mocks.nodes.at(-1)?.title).toBe("Ventile_monteur"));
    await userEvent.click(screen.getByRole("button", { name: "Kabel" }));
    await waitFor(() => expect(mocks.nodes.at(-1)?.title).toBe("Kabel_monteur"));
  });

  it("renders the view's rows once the deferred grid mounts", async () => {
    render(<AufmassPage />);
    await waitFor(() => expect(screen.getByDisplayValue("Ventil A")).toBeInTheDocument());
    expect(screen.getByDisplayValue("Ventil B")).toBeInTheDocument();
    expect(screen.getByText(/2 rows/)).toBeInTheDocument();
  });

  it("commits a checkbox cell through patchRow", async () => {
    render(<AufmassPage />);
    await waitFor(() => screen.getByDisplayValue("Ventil B"));
    const boxes = screen.getAllByRole("checkbox", { name: "Done" });
    await userEvent.click(boxes[1] as HTMLElement);
    expect(mocks.patchRow.mutate).toHaveBeenCalledWith({ rowId: 11, data: { "4": true } });
  });

  it("requires the delete confirmation before mutating", async () => {
    render(<AufmassPage />);
    await waitFor(() => screen.getByDisplayValue("Ventil A"));
    await userEvent.click(screen.getAllByRole("button", { name: "Delete row" })[0] as HTMLElement);
    expect(mocks.deleteRow.mutate).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete row" }));
    expect(mocks.deleteRow.mutate).toHaveBeenCalledWith({
      node: expect.objectContaining({ title: "Ventile_monteur" }),
      rowId: 10,
    });
  });

  it("gates the add-row submit on mandatory fields", async () => {
    render(<AufmassPage />);
    await waitFor(() => screen.getByDisplayValue("Ventil A"));
    await userEvent.click(screen.getAllByRole("button", { name: "Add row" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Add row" });
    // Mandatory Pos.Nr. empty → submit disabled.
    expect(submit).toBeDisabled();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Pos.Nr." }), "02.01");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Bezeichnung" }), "Ventil C");
    await userEvent.click(submit);
    expect(mocks.addRow.mutate).toHaveBeenCalledWith(
      {
        node: expect.objectContaining({ title: "Ventile_monteur" }),
        data: { "1": "02.01", "2": "Ventil C" },
      },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });
});

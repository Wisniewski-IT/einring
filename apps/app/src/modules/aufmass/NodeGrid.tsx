import { FilterX, Loader2, Plus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  type useAufmassAddRow,
  useAufmassDeleteRow,
  useAufmassNode,
  useAufmassPatchRow,
  useNextcloudConnection,
} from "~/api/hooks";
import type { TableColumn, TableNode, TableRow } from "~/api/types";
import { TruncatedText } from "./cells";
import { AddAmountDialog, AddRowDialog } from "./dialogs";
import { ColumnFilter, ColumnVisibilityMenu, MultiSelectFilter } from "./filters";
import { RowEditor } from "./RowEditor";
import {
  addRowLabel,
  baseOf,
  displayTitle,
  editorOf,
  groupOf,
  itemKindOf,
  META_FILTER_ID,
  statusOf,
} from "./utils";

export function NodeGrid({
  node,
  addRow,
  addOpen,
  onAddOpenChange,
  appTitle,
}: {
  node: TableNode;
  addRow: ReturnType<typeof useAufmassAddRow>;
  addOpen: boolean;
  onAddOpenChange: (open: boolean) => void;
  appTitle?: string;
}) {
  const { t } = useTranslation();
  const view = useAufmassNode(node);
  const deleteRow = useAufmassDeleteRow();
  const patchRow = useAufmassPatchRow(node);
  const [filters, setFilters] = useState<Record<number, string | Set<string>>>({});
  const [amountRow, setAmountRow] = useState<TableRow | null>(null);
  // Mutation errors render inside their dialog — a page-level banner hides behind the modal.
  const [amountError, setAmountError] = useState<string>();
  const [addError, setAddError] = useState<string>();
  const tableRef = useRef<HTMLTableElement>(null);

  // Per-user, per-node column visibility — persisted in localStorage so it
  // survives reloads; re-read if the connection's loginName arrives late.
  const connection = useNextcloudConnection().data;
  const loginName = connection?.status === "connected" ? connection.loginName : "anonymous";
  const storageKey = `aufmass:hidden-columns:${loginName}:${node.type}:${node.id}`;
  const [hiddenCols, setHiddenCols] = useState<Set<number>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(storageKey) ?? "[]") as number[]);
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      setHiddenCols(new Set(JSON.parse(localStorage.getItem(storageKey) ?? "[]") as number[]));
    } catch {
      setHiddenCols(new Set());
    }
  }, [storageKey]);
  const toggleCol = (id: number, visible: boolean) =>
    setHiddenCols((prev) => {
      const next = new Set(prev);
      if (visible) next.delete(id);
      else next.add(id);
      localStorage.setItem(storageKey, JSON.stringify([...next]));
      return next;
    });

  // Defer the heavy grid render one frame: this commit paints the spinner
  // first, then the (possibly large) table mounts in the next render. Latches
  // on — later refetches update in place without unmounting the grid.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready || !view.data) return;
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, [view.data, ready]);

  // Cap column widths only when the natural (uncapped) table width overflows
  // the wrap — measure without the class, re-apply if needed. The measurement
  // forces a synchronous layout, so it only runs when inputs change plus on
  // wrap resize; the class toggle itself is synchronous (no flicker).
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps re-trigger the width measurement on data/filter/visibility changes
  useLayoutEffect(() => {
    const table = tableRef.current;
    const wrap = table?.closest(".aufmass-table-wrap");
    if (!table || !wrap) return;
    const update = () => {
      table.classList.remove("aufmass-table--capped");
      table.classList.toggle("aufmass-table--capped", table.scrollWidth > wrap.clientWidth);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [view.data, filters, hiddenCols]);

  const setFilter = (colId: number, f: string | Set<string> | undefined) =>
    setFilters((prev) => {
      const next = { ...prev };
      if (f === undefined || f === "" || (f instanceof Set && f.size === 0)) delete next[colId];
      else next[colId] = f;
      return next;
    });

  if (view.isPending)
    return (
      <p className="muted">
        {appTitle
          ? t("modules.aufmass.loadingList", { list: baseOf(node.title), app: appTitle })
          : t("modules.aufmass.loading")}
      </p>
    );
  if (view.isError) {
    return (
      <div className="alert alert--danger row">
        <span>{t("modules.aufmass.error", { status: statusOf(view.error) })}</span>
        <Button variant="outlined" onClick={() => void view.refetch()}>
          {t("modules.aufmass.retry")}
        </Button>
      </div>
    );
  }
  const data = view.data;
  if (!data) return null;

  // First frame after data arrives: cheap spinner commit so the user sees
  // feedback while the full grid mounts on the next render.
  if (!ready) {
    return (
      <p className="muted row">
        {appTitle
          ? t("modules.aufmass.readingList", { list: baseOf(node.title), app: appTitle })
          : t("modules.aufmass.loading")}
        <Loader2 className="size-4 animate-spin" aria-hidden />
      </p>
    );
  }

  const matches = (c: TableColumn, r: TableRow) => {
    const f = filters[c.id];
    if (f === undefined) return true;
    const cell = r.cells[String(c.id)];
    if (f instanceof Set) return f.has(String(cell ?? ""));
    if (c.type === "number" || c.computed === true) {
      const n = Number(f);
      return Number.isFinite(n) && Number(cell) === n;
    }
    return String(cell ?? "")
      .toLowerCase()
      .includes(f.toLowerCase());
  };
  // Monteur checklist UX (Bauelemente): each planned unit gets its own row —
  // Anz−Verbaut unchecked copies plus Verbaut checked copies; toggling PATCHes
  // ±1. Kanal/Rohr instead get a "+" button that adds a decimal amount.
  const monteur =
    groupOf(node.title) === "monteur" &&
    data.plannedColumnId !== undefined &&
    data.verbautColumnId !== undefined;
  const monteurItem = monteur ? itemKindOf(node.title) : null;

  const metaFilter = filters[META_FILTER_ID];
  const itemKind = itemKindOf(node.title);
  const rows = data.rows.filter((r) => {
    if (
      (metaFilter instanceof Set && metaFilter.size > 0 && !metaFilter.has(editorOf(r))) ||
      !data.columns.every((c) => matches(c, r))
    )
      return false;
    // Kanal/Rohr: positions without a Wert (empty or 0) hide — in all views.
    if ((itemKind === "kanal" || itemKind === "rohr") && data.plannedColumnId !== undefined) {
      const wert = Number(r.cells[String(data.plannedColumnId)]);
      if (!Number.isFinite(wert) || wert === 0) return false;
    }
    return true;
  });

  // Auto-hide columns whose cells are all empty ("", "-", "*" — checked over
  // every row, filters don't change it). Pos.Nr. and LV-Nummer are exempt.
  const columns = data.columns.filter((c) => {
    if (hiddenCols.has(c.id)) return false;
    if (monteur && monteurItem === "bauelement" && c.id === data.plannedColumnId) return false;
    const titleKey = c.title.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (titleKey === "posnr" || titleKey === "lvnummer") return true;
    return data.rows.some((r) => {
      const v = r.cells[String(c.id)];
      return v !== undefined && v !== null && !["", "-", "*"].includes(String(v).trim());
    });
  });
  const exploded =
    monteur && monteurItem === "bauelement"
      ? rows.flatMap((r) => {
          const anz = Math.max(0, Math.floor(Number(r.cells[String(data.plannedColumnId)])) || 0);
          const verbaut = Math.max(
            0,
            Math.floor(Number(r.cells[String(data.verbautColumnId)])) || 0,
          );
          const open = Math.max(0, Math.max(1, anz) - verbaut);
          const total = Math.max(1, open + verbaut);
          return Array.from({ length: total }, (_, i) => ({ row: r, built: i < verbaut }));
        })
      : rows.map((r) => ({ row: r, built: null }));

  return (
    <>
      <div className="table-wrap aufmass-table-wrap">
        <table ref={tableRef} className="data-table aufmass-table">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.id} scope="col" style={c.width ? { width: `${c.width}px` } : undefined}>
                  <TruncatedText text={displayTitle(t, c)} />
                </th>
              ))}
              {!monteur && (
                <th scope="col">
                  <TruncatedText text={t("modules.aufmass.lastEdit")} />
                </th>
              )}
              <th scope="col">
                <span className="sr-only">{t("modules.aufmass.deleteRow")}</span>
                <ColumnVisibilityMenu
                  columns={data.columns}
                  hidden={hiddenCols}
                  onToggle={toggleCol}
                />
              </th>
            </tr>
            <tr className="aufmass-filter-row">
              {columns.map((c) => (
                <th key={c.id}>
                  <ColumnFilter
                    column={c}
                    rows={data.rows}
                    value={filters[c.id]}
                    onChange={(v) => setFilter(c.id, v)}
                  />
                </th>
              ))}
              {!monteur && (
                <th>
                  <MultiSelectFilter
                    options={[...new Set(data.rows.map(editorOf))]
                      .filter((v) => v !== "")
                      .sort((a, b) => a.localeCompare(b))}
                    selected={
                      filters[META_FILTER_ID] instanceof Set
                        ? (filters[META_FILTER_ID] as Set<string>)
                        : new Set<string>()
                    }
                    label={t("modules.aufmass.filterColumn", {
                      column: t("modules.aufmass.lastEdit"),
                    })}
                    onChange={(v) => setFilter(META_FILTER_ID, v)}
                  />
                </th>
              )}
              <th>
                <Tooltip>
                  <TooltipTrigger
                    className="aufmass-filter__trigger"
                    aria-label={t("modules.aufmass.clearFilters")}
                    disabled={Object.keys(filters).length === 0}
                    onClick={() => setFilters({})}
                  >
                    <FilterX className="size-4" aria-hidden />
                  </TooltipTrigger>
                  <TooltipContent>{t("modules.aufmass.clearFilters")}</TooltipContent>
                </Tooltip>
              </th>
            </tr>
          </thead>
          <tbody>
            {exploded.map(({ row, built }, i) => (
              <RowEditor
                // biome-ignore lint/suspicious/noArrayIndexKey: per-unit copies of one row have no unique id
                key={`${row.id}:${i}`}
                view={{ ...data, columns }}
                row={row}
                showMeta={!monteur}
                patchRow={patchRow}
                verbautToggle={
                  built !== null && data.verbautColumnId !== undefined
                    ? {
                        columnId: data.verbautColumnId,
                        checked: built,
                        value: Number(row.cells[String(data.verbautColumnId)]) || 0,
                      }
                    : undefined
                }
                verbautAdd={
                  monteur && monteurItem !== "bauelement" && data.verbautColumnId !== undefined
                    ? { columnId: data.verbautColumnId, onAdd: () => setAmountRow(row) }
                    : undefined
                }
                decimals={itemKindOf(node.title) === "kanal" ? 2 : undefined}
                restUnit={(() => {
                  const kind = itemKindOf(node.title);
                  return kind
                    ? t(`modules.aufmass.restUnit_${kind}`, { defaultValue: "" }) || undefined
                    : undefined;
                })()}
                onDelete={() => deleteRow.mutate({ node, rowId: row.id })}
              />
            ))}
          </tbody>
        </table>
        {data.rows.length === 0 && (
          <p className="muted" style={{ padding: "var(--space-3)" }}>
            {t("modules.aufmass.empty")}
          </p>
        )}
      </div>
      <div className="row">
        <h3>
          {data.title}{" "}
          <span className="muted" style={{ fontSize: "var(--font-size-sm)" }}>
            {t("modules.aufmass.rowCount", { count: data.rows.length })}
          </span>
        </h3>
        <Button
          variant="outlined"
          className="aufmass-add-btn"
          onClick={() => onAddOpenChange(true)}
          disabled={addRow.isPending}
        >
          <Plus /> {addRowLabel(t, node.title)}
        </Button>
      </div>
      <AddRowDialog
        open={addOpen}
        onOpenChange={(o) => {
          setAddError(undefined);
          onAddOpenChange(o);
        }}
        columns={data.allColumns ?? data.columns}
        title={addRowLabel(t, node.title)}
        pending={addRow.isPending}
        error={addError}
        onSubmit={(data) =>
          addRow.mutate(
            { node, data },
            {
              onSuccess: () => onAddOpenChange(false),
              onError: (e) => setAddError(t("modules.aufmass.error", { status: statusOf(e) })),
            },
          )
        }
      />
      {data.verbautColumnId !== undefined && (
        <AddAmountDialog
          row={amountRow}
          columnId={data.verbautColumnId}
          decimals={itemKindOf(node.title) === "kanal" ? 2 : undefined}
          rest={(() => {
            if (!amountRow || data.plannedColumnId === undefined) return undefined;
            const planned = Number(amountRow.cells[String(data.plannedColumnId)]);
            const verbaut = Number(amountRow.cells[String(data.verbautColumnId)]) || 0;
            return Number.isFinite(planned) ? planned - verbaut : undefined;
          })()}
          columnTitle={data.columns.find((c) => c.id === data.verbautColumnId)?.title ?? "Verbaut"}
          item={t(`modules.aufmass.item.${monteurItem ?? "kanal"}`)}
          unit={(() => {
            // The row's own Einheit cell wins (Kanal carries units per row);
            // otherwise the per-item default unit applies.
            const einheitCol = data.columns.find(
              (c) => c.title.toLowerCase().replace(/[^a-z0-9]/g, "") === "einheit",
            );
            const cellUnit =
              einheitCol && amountRow ? String(amountRow.cells[String(einheitCol.id)] ?? "") : "";
            return (
              cellUnit ||
              t(`modules.aufmass.unit_${monteurItem ?? "default"}`, {
                defaultValue: t("modules.aufmass.unit_default"),
              })
            );
          })()}
          pending={patchRow.isPending}
          error={amountError}
          onClose={() => {
            setAmountError(undefined);
            setAmountRow(null);
          }}
          onSubmit={(amount) => {
            const verbautId = data.verbautColumnId;
            if (!amountRow || verbautId === undefined) return;
            const current = Number(amountRow.cells[String(verbautId)]) || 0;
            setAmountError(undefined);
            patchRow.mutate(
              { rowId: amountRow.id, data: { [verbautId]: current + amount } },
              {
                onSuccess: () => setAmountRow(null),
                onError: (e) => setAmountError(t("modules.aufmass.error", { status: statusOf(e) })),
              },
            );
          }}
        />
      )}
      {(addRow.isError || deleteRow.isError || patchRow.isError) && (
        <div className="alert alert--danger">
          {t("modules.aufmass.error", {
            status: statusOf(addRow.error ?? deleteRow.error ?? patchRow.error),
          })}
        </div>
      )}
    </>
  );
}

/** Column-visibility dropdown in the title row — checked = shown. */

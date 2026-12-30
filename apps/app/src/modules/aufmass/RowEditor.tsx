import { CircleUserRound, Loader2, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { useAufmassPatchRow } from "~/api/hooks";
import type { TableRow, TableView } from "~/api/types";
import { CellEditor } from "./cells";
import { editorOf, formatDateTime, isChecked } from "./utils";

export function RowEditor({
  view,
  row,
  showMeta,
  patchRow,
  verbautToggle,
  verbautAdd,
  decimals,
  restUnit,
  onDelete,
}: {
  view: TableView;
  row: TableRow;
  showMeta: boolean;
  patchRow: ReturnType<typeof useAufmassPatchRow>;
  /** Monteur mode: this copy is one installed unit — Verbaut renders as a ±1 checkbox. */
  verbautToggle?: { columnId: number; checked: boolean; value: number };
  /** Monteur mode (Kanal/Rohr): Verbaut shows its number plus a "+" that opens the amount dialog. */
  verbautAdd?: { columnId: number; onAdd: () => void };
  /** Fixed fraction digits for displayed numbers (e.g. Kanal: always x,xx). */
  decimals?: number;
  /** Unit suffix appended to the computed Rest column's values. */
  restUnit?: string;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const commit = (columnId: number, value: unknown) =>
    patchRow.mutate({ rowId: row.id, data: { [columnId]: value } });
  // `entfällt` rows stay visible but struck through (FR-009).
  const cancelledCol = view.columns.find(
    (c) => c.type === "selection" && c.subtype === "check" && /entfällt/i.test(c.title),
  );
  const cancelled = cancelledCol !== undefined && isChecked(row.cells[String(cancelledCol.id)]);
  const editedBy = editorOf(row) || undefined;
  const editedAt = row.lastEditAt ?? row.createdAt;

  return (
    <tr className={cancelled ? "aufmass-row--cancelled" : undefined}>
      {view.columns.map((c) => (
        <td
          key={c.id}
          className={c.computed ? "aufmass-cell--right" : undefined}
          style={c.width ? { width: `${c.width}px` } : undefined}
        >
          {verbautToggle && c.id === verbautToggle.columnId ? (
            patchRow.isPending && patchRow.variables?.rowId === row.id ? (
              <Loader2
                className="size-4 animate-spin text-current aufmass-cell__loader"
                aria-label={t("modules.aufmass.loading")}
              />
            ) : (
              <Checkbox
                checked={verbautToggle.checked}
                disabled={cancelled}
                aria-label={c.title}
                onCheckedChange={(v) =>
                  commit(c.id, Math.max(0, verbautToggle.value + (v === true ? 1 : -1)))
                }
              />
            )
          ) : verbautAdd && c.id === verbautAdd.columnId ? (
            <span className="aufmass-verbaut">
              <CellEditor
                column={c}
                value={row.cells[String(c.id)]}
                locked={row.original === true}
                decimals={decimals}
                restUnit={restUnit}
                onCommit={(v) => commit(c.id, v)}
              />
              {patchRow.isPending && patchRow.variables?.rowId === row.id ? (
                <Loader2
                  className="size-4 animate-spin text-current aufmass-cell__loader"
                  aria-label={t("modules.aufmass.loading")}
                />
              ) : (
                <button
                  type="button"
                  className="aufmass-verbaut__add"
                  disabled={cancelled}
                  aria-label={t("modules.aufmass.addAmountTitle")}
                  onClick={verbautAdd.onAdd}
                >
                  <Plus className="size-3.5" aria-hidden />
                </button>
              )}
            </span>
          ) : (
            <CellEditor
              column={c}
              value={row.cells[String(c.id)]}
              locked={row.original === true}
              decimals={decimals}
              restUnit={restUnit}
              onCommit={(v) => commit(c.id, v)}
            />
          )}
        </td>
      ))}
      {showMeta && (
        <td className="aufmass-row__meta">
          {editedBy ? (
            <Tooltip>
              <TooltipTrigger className="aufmass-row__meta-trigger" aria-label={editedBy}>
                <CircleUserRound className="size-4" aria-hidden />
              </TooltipTrigger>
              <TooltipContent>
                {editedBy}
                {editedAt ? (
                  <>
                    <br />
                    {formatDateTime(editedAt)}
                  </>
                ) : null}
              </TooltipContent>
            </Tooltip>
          ) : (
            "—"
          )}
        </td>
      )}
      <td>
        <DeleteButton onConfirm={onDelete} disabled={row.original === true} />
      </td>
    </tr>
  );
}

/** Delete affordance with a confirmation modal before the row is actually dropped. */
export function DeleteButton({
  onConfirm,
  disabled,
}: {
  onConfirm: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="text"
        size="clear"
        className="aufmass-row__delete"
        disabled={disabled}
        onClick={() => setOpen(true)}
        aria-label={t("modules.aufmass.deleteRow")}
      >
        <Trash2 />
      </Button>
      <ModalOverlay
        className="app-modal-overlay"
        isOpen={open}
        onOpenChange={setOpen}
        isDismissable
      >
        <Modal className="app-modal">
          <Dialog>
            <Heading slot="title">{t("modules.aufmass.deleteConfirmTitle")}</Heading>
            <p className="muted">{t("modules.aufmass.deleteConfirm")}</p>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <Button variant="text" onClick={() => setOpen(false)}>
                {t("modules.aufmass.cancel")}
              </Button>
              <Button
                variant="outlined"
                onClick={() => {
                  setOpen(false);
                  onConfirm();
                }}
              >
                {t("modules.aufmass.deleteRow")}
              </Button>
            </div>
          </Dialog>
        </Modal>
      </ModalOverlay>
    </>
  );
}

import { useEffect, useState } from "react";
import { Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { TableColumn, TableRow } from "~/api/types";
import { formatNumber } from "~/components/DataTable";
import { isChecked } from "./utils";

/** Entry form for new rows — one control per editable column, in a modal. */
export function AddRowDialog({
  open,
  onOpenChange,
  columns,
  title,
  pending,
  error,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  columns: TableColumn[];
  title: string;
  pending: boolean;
  error?: string;
  onSubmit: (data: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  const [values, setValues] = useState<Record<number, unknown>>({});
  // All real columns get a form field — readonly view columns too (the view
  // forbids row editing, so this dialog is the data-entry path). Only the
  // BFF-synthetic computed columns drop out (no backing column to write).
  const editable = columns.filter((c) => !c.computed);
  const set = (id: number, v: unknown) => setValues((prev) => ({ ...prev, [id]: v }));
  // Mandatory fields (Tables `mandatory` / view columnSettings) must be filled
  // before the row can be submitted.
  const missing = editable.some(
    (c) => c.mandatory === true && (values[c.id] === undefined || values[c.id] === ""),
  );
  const submit = () => {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(values)) if (v !== undefined) data[k] = v;
    onSubmit(data);
  };
  return (
    <ModalOverlay
      className="app-modal-overlay"
      isOpen={open}
      onOpenChange={(o) => {
        if (!o) setValues({});
        onOpenChange(o);
      }}
      isDismissable
    >
      <Modal className="app-modal">
        <Dialog>
          <Heading slot="title">{title}</Heading>
          <div className="app-modal__scroll aufmass-add-form">
            {editable.map((c) => (
              <div key={c.id} className="aufmass-add-form__field">
                <span>
                  {c.title}
                  {c.mandatory === true && (
                    <span aria-hidden className="aufmass-add-form__required">
                      {" "}
                      *
                    </span>
                  )}
                </span>
                {c.type === "number" ? (
                  <Input
                    type="number"
                    value={values[c.id] === undefined ? "" : String(values[c.id])}
                    aria-label={c.title}
                    required={c.mandatory === true}
                    onChange={(e) =>
                      set(c.id, e.target.value === "" ? undefined : Number(e.target.value))
                    }
                  />
                ) : c.type === "selection" && c.subtype === "check" ? (
                  <Checkbox
                    checked={isChecked(values[c.id])}
                    onCheckedChange={(v) => set(c.id, v === true)}
                    aria-label={c.title}
                  />
                ) : c.type === "selection" && c.options?.length ? (
                  <Select
                    value={values[c.id] === undefined ? "" : String(values[c.id])}
                    onValueChange={(v) => set(c.id, Number(v))}
                  >
                    <SelectTrigger className="w-full" aria-label={c.title}>
                      <SelectValue placeholder={t("modules.aufmass.selectPlaceholder")} />
                    </SelectTrigger>
                    <SelectContent>
                      {c.options.map((o) => (
                        <SelectItem key={o.id} value={String(o.id)}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    type="text"
                    value={typeof values[c.id] === "string" ? (values[c.id] as string) : ""}
                    aria-label={c.title}
                    required={c.mandatory === true}
                    onChange={(e) => set(c.id, e.target.value === "" ? undefined : e.target.value)}
                  />
                )}
              </div>
            ))}
          </div>
          {error && <div className="alert alert--danger">{error}</div>}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <Button variant="text" onClick={() => onOpenChange(false)} disabled={pending}>
              {t("modules.aufmass.cancel")}
            </Button>
            <Button variant="outlined" onClick={submit} disabled={pending || missing}>
              {title}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

/** Decimal-amount input for Kanal/Rohr monteur rows — adds to Verbaut. */
export function AddAmountDialog({
  row,
  columnId,
  columnTitle,
  rest,
  decimals,
  item,
  unit,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  row: TableRow | null;
  columnId: number;
  columnTitle: string;
  /** Localized item name (Kanal/Rohr) for the amount-field label. */
  item: string;
  /** Remaining planned quantity (Soll − Verbaut) shown as "Verfügbar". */
  rest?: number;
  /** Fixed fraction digits for displayed numbers (e.g. Kanal: always x,xx). */
  decimals?: number;
  unit: string;
  pending: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (amount: number) => void;
}) {
  const { t } = useTranslation();
  const [amount, setAmount] = useState("");
  // Fresh, empty input for every row the dialog opens on.
  const rowId = row?.id;
  useEffect(() => {
    if (rowId !== undefined) setAmount("");
  }, [rowId]);
  // Accept both decimal separators — de/fr/ru users type the comma.
  const value = Number(amount.replace(",", "."));
  const current = row ? Number(row.cells[String(columnId)]) || 0 : 0;
  const exceeded = rest !== undefined && Number.isFinite(value) && value > rest;
  return (
    <ModalOverlay
      className="app-modal-overlay"
      isOpen={row !== null}
      onOpenChange={(o) => {
        if (!o) {
          setAmount("");
          onClose();
        }
      }}
      isDismissable
    >
      <Modal className="app-modal">
        <Dialog>
          <Heading slot="title">{t("modules.aufmass.addAmountTitle")}</Heading>
          <div className="aufmass-add-form">
            <div className="aufmass-add-form__field">
              <span>{columnTitle}</span>
              <span className="aufmass-verbaut__current">
                {formatNumber(current, decimals)} {unit}
              </span>
            </div>
            {rest !== undefined && (
              <div className="aufmass-add-form__field">
                <span className={exceeded ? "aufmass-add-form__error" : undefined}>
                  {t("modules.aufmass.available")}
                </span>
                <span
                  className={`aufmass-verbaut__current${exceeded ? " aufmass-add-form__error" : ""}`}
                >
                  {formatNumber(rest, decimals)} {unit}
                  {exceeded ? ` ${t("modules.aufmass.exceeded")}` : ""}
                  {exceeded && Number.isFinite(value) && value > rest * 10 && (
                    <span className="aufmass-add-form__mindblown"> 🤯</span>
                  )}
                </span>
              </div>
            )}
            <div className="aufmass-add-form__field">
              <span>
                {t("modules.aufmass.addAmountLabel", { item, unit })}
                <span aria-hidden className="aufmass-add-form__required">
                  {" "}
                  *
                </span>
              </span>
              <Input
                type="text"
                inputMode="decimal"
                value={amount}
                aria-label={t("modules.aufmass.addAmountTitle")}
                required
                autoFocus
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
          </div>
          {error && <div className="alert alert--danger">{error}</div>}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <Button variant="text" tabIndex={-1} onClick={onClose} disabled={pending}>
              {t("modules.aufmass.cancel")}
            </Button>
            <Button
              variant="outlined"
              onClick={() => onSubmit(value)}
              disabled={pending || !Number.isFinite(value) || value <= 0 || exceeded}
            >
              {t("modules.aufmass.add")}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

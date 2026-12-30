import { Eye, ListFilter } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { Menu, MenuCheckboxItem, MenuContent, MenuTrigger } from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { TableColumn, TableRow } from "~/api/types";
import { displayTitle } from "./utils";

/** Columns that must always stay visible — the row's identity fields. */
const PROTECTED = ["bezeichnung", "raum"];

/** Column-visibility dropdown in the title row — checked = shown. */
export function ColumnVisibilityMenu({
  columns,
  hidden,
  onToggle,
}: {
  columns: TableColumn[];
  hidden: Set<number>;
  onToggle: (id: number, visible: boolean) => void;
}) {
  const { t } = useTranslation();
  const hidable = columns.filter(
    (c) => !PROTECTED.includes(c.title.toLowerCase().replace(/[^a-z0-9]/g, "")),
  );
  const label = t("modules.aufmass.hideColumns");
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger asChild>
          <MenuTrigger className="aufmass-filter__trigger" aria-label={label}>
            <Eye className="size-4" aria-hidden />
          </MenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <MenuContent>
        {hidable.map((c) => (
          <MenuCheckboxItem
            key={c.id}
            checked={!hidden.has(c.id)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={(on) => onToggle(c.id, on === true)}
          >
            {displayTitle(t, c)}
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Per-column filter control — number input, text match, or multi-select dropdown. */
export function ColumnFilter({
  column,
  rows,
  value,
  onChange,
}: {
  column: TableColumn;
  rows: TableRow[];
  value: string | Set<string> | undefined;
  onChange: (v: string | Set<string> | undefined) => void;
}) {
  const { t } = useTranslation();
  const label = t("modules.aufmass.filterColumn", { column: column.title });
  const textValue = typeof value === "string" ? value : "";
  // Anz (planned quantity) gets no filter.
  if (column.title.trim().toLowerCase() === "anz") return null;
  if (column.type === "number" || column.computed === true) {
    return (
      <Input
        type="number"
        className="csv-cell__input aufmass-cell-input h-7"
        size={4}
        value={textValue}
        aria-label={label}
        onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)}
      />
    );
  }
  if (column.type !== "text" && column.type !== "link") return null;
  // Bezeichnung/Pos.Nr./LV-Nummer always get the text-input filter.
  const titleKey = column.title.toLowerCase().replace(/[^a-z0-9]/g, "");
  const forceTextFilter = ["bezeichnung", "posnr", "lvnummer"].includes(titleKey);
  const distinct = [...new Set(rows.map((r) => String(r.cells[String(column.id)] ?? "")))].sort(
    (a, b) => a.localeCompare(b),
  );
  if (forceTextFilter || distinct.length > 10) {
    return (
      <Input
        type="text"
        className="csv-cell__input aufmass-cell-input h-7"
        size={8}
        value={textValue}
        aria-label={label}
        onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)}
      />
    );
  }
  const selected = value instanceof Set ? value : new Set<string>();
  return (
    <MultiSelectFilter options={distinct} selected={selected} label={label} onChange={onChange} />
  );
}

/** Multi-select checkbox dropdown — stays open while toggling values. */
export function MultiSelectFilter({
  options,
  selected,
  label,
  onChange,
}: {
  options: string[];
  selected: Set<string>;
  label: string;
  onChange: (v: Set<string> | undefined) => void;
}) {
  const { t } = useTranslation();
  const toggle = (v: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(v);
    else next.delete(v);
    onChange(next.size === 0 ? undefined : next);
  };
  return (
    <Menu>
      <MenuTrigger className="aufmass-filter__trigger" aria-label={label}>
        <ListFilter className="size-4" aria-hidden />
        {selected.size > 0 && <span className="aufmass-filter__count">{selected.size}</span>}
      </MenuTrigger>
      <MenuContent>
        {options.map((v) => (
          <MenuCheckboxItem
            key={v}
            checked={selected.has(v)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={(on) => toggle(v, on === true)}
          >
            {v === "" ? t("modules.aufmass.filterEmpty") : v}
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

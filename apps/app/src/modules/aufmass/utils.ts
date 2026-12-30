import type { TFunction } from "i18next";
import { ApiError } from "~/api/client";
import type { TableColumn, TableRow } from "~/api/types";

export const statusOf = (e: unknown) => (e instanceof ApiError ? e.status : "?");

export const isChecked = (v: unknown) => v === true || v === 1 || v === "true";
/** Synthetic filter id for the meta ("edited") column — real column ids are positive. */
export const META_FILTER_ID = -2;
/** Group-view suffixes (FR-016): `&lt;table&gt;_gf|_plan|_monteur|_abrechnung` (`-` separator seen for `_gf`). */
export const GROUPS = ["gf", "plan", "monteur", "abrechnung"] as const;
export type Group = (typeof GROUPS)[number];
const GROUP_SUFFIX = /[-_](gf|plan|monteur|abrechnung)$/i;
export const groupOf = (title: string): Group | undefined =>
  GROUPS.find((g) => g === GROUP_SUFFIX.exec(title)?.[1]?.toLowerCase());
export const baseOf = (title: string) => title.replace(GROUP_SUFFIX, "");

/** Item kind derived from the base table title's last segment. */
const ITEM_KINDS = [
  [/^bauelement/i, "bauelement"],
  [/^kan/i, "kanal"],
  [/^rohr/i, "rohr"],
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number][1];

export function itemKindOf(title: string | undefined): ItemKind | null {
  const segment = title ? (baseOf(title).split(/[-_]/).pop() ?? "") : "";
  return ITEM_KINDS.find(([re]) => re.test(segment))?.[1] ?? null;
}

/** Display title — computed columns and real "Restmenge" columns use the
 * translated short label. */
export function displayTitle(t: TFunction, c: TableColumn): string {
  const key = c.title.toLowerCase().replace(/[^a-z0-9]/g, "");
  return c.computed || key === "restmenge"
    ? t(`modules.aufmass.${key}`, { defaultValue: c.title })
    : c.title;
}

export function addRowLabel(t: TFunction, title: string | undefined): string {
  const kind = itemKindOf(title);
  return kind
    ? t("modules.aufmass.addItem", { item: t(`modules.aufmass.item.${kind}`) })
    : t("modules.aufmass.addRow");
}
export const editorOf = (r: TableRow) =>
  r.lastEditByDisplayName ?? r.lastEditBy ?? r.createdByDisplayName ?? r.createdBy ?? "";
/** `YYYY-MM-DD HH:mm` — 24h, local time. */
export const formatDateTime = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

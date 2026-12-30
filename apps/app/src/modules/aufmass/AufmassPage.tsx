import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAufmassAddRow, useAufmassApplication, useNextcloudConnection } from "~/api/hooks";
import type { TableNode } from "~/api/types";
import { NextcloudGate } from "~/components/NextcloudGate";
import { DEBUG_EVENT, isDebug } from "~/debug";
import { NodeGrid } from "./NodeGrid";
import { addRowLabel, baseOf, GROUPS, type Group, groupOf, statusOf } from "./utils";
export function AufmassPage() {
  return (
    <TooltipProvider delayDuration={0}>
      <NextcloudGate>
        <AufmassContent />
      </NextcloudGate>
    </TooltipProvider>
  );
}

function AufmassContent() {
  const { t } = useTranslation();
  const connected = useNextcloudConnection().data?.status === "connected";
  const app = useAufmassApplication(connected);
  const addRow = useAufmassAddRow();
  const [node, setNode] = useState<TableNode | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  // Auto-open the user's role view of the first base once the application loads.
  useEffect(() => {
    const nodes = app.data?.nodes;
    if (node !== null || !nodes?.length) return;
    const first = nodes[0];
    if (!first) return;
    const base = baseOf(first.title);
    const role = (app.data?.roles ?? [])
      .map((g) =>
        nodes.find((n) => n.type === "view" && groupOf(n.title) === g && baseOf(n.title) === base),
      )
      .find(Boolean);
    setNode(role ?? first);
  }, [app.data, node]);

  const [debug, setDebug] = useState(isDebug());
  useEffect(() => {
    const on = () => setDebug(isDebug());
    window.addEventListener(DEBUG_EVENT, on);
    return () => window.removeEventListener(DEBUG_EVENT, on);
  }, []);

  if (app.isPending) return <p className="muted">{t("modules.aufmass.loading")}</p>;
  if (app.isError) {
    return (
      <div className="alert alert--danger row">
        <span>{t("modules.aufmass.error", { status: statusOf(app.error) })}</span>
        <Button variant="outlined" onClick={() => void app.refetch()}>
          {t("modules.aufmass.retry")}
        </Button>
      </div>
    );
  }
  const data = app.data;
  if (!data || data.nodes.length === 0) {
    return <p className="muted">{t("modules.aufmass.emptyApp")}</p>;
  }

  const bases = [...new Set(data.nodes.map((n) => baseOf(n.title)))];
  const currentBase = node ? baseOf(node.title) : null;
  const group = node ? groupOf(node.title) : undefined;
  const viewFor = (base: string, g: Group) =>
    data.nodes.find((n) => n.type === "view" && groupOf(n.title) === g && baseOf(n.title) === base);
  const primaryOf = (base: string) =>
    data.nodes.find((n) => n.title === base) ?? data.nodes.find((n) => baseOf(n.title) === base);
  // Each NC group sees only its assigned role view (BFF `roles`); the group
  // switcher — and switching itself — only exists while Debug is on.
  const roleView = (base: string) => {
    for (const g of data.roles ?? []) {
      const v = viewFor(base, g as Group);
      if (v) return v;
    }
    return undefined;
  };
  const pick = (base: string) => {
    const preferred =
      debug && group
        ? (viewFor(base, group) ?? primaryOf(base))
        : (roleView(base) ?? primaryOf(base));
    if (preferred) setNode(preferred);
  };
  const hasGroupViews = currentBase !== null && GROUPS.some((g) => viewFor(currentBase, g));

  return (
    <section className="stack">
      <div className="row">
        <h2>{data.name}</h2>
        {bases.map((b) => (
          <Button
            key={b}
            variant={b === currentBase ? "outlined" : "text"}
            className="aufmass-node-btn"
            onClick={() => pick(b)}
          >
            <span className="aufmass-node-btn__label">{b}</span>
          </Button>
        ))}
        <Button variant="text">{t("modules.aufmass.einbauteileliste")}</Button>
        {node && currentBase && hasGroupViews && debug && (
          <Select
            value={group ?? ""}
            onValueChange={(g) => {
              const sib = viewFor(currentBase, g as Group);
              if (sib) setNode(sib);
            }}
          >
            <SelectTrigger
              className="aufmass-view-select h-8"
              aria-label={t("modules.aufmass.viewAs")}
            >
              <SelectValue placeholder={t("modules.aufmass.viewAs")} />
            </SelectTrigger>
            <SelectContent>
              {GROUPS.map((g) => (
                <SelectItem key={g} value={g} disabled={!viewFor(currentBase, g)}>
                  {t(`modules.aufmass.group_${g}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {node && (
          <Button
            variant="outlined"
            className="aufmass-add-btn"
            onClick={() => setAddOpen(true)}
            disabled={addRow.isPending}
          >
            <Plus /> {addRowLabel(t, node.title)}
          </Button>
        )}
      </div>
      {node && (
        <NodeGrid
          key={`${node.type}:${node.id}`}
          node={node}
          addRow={addRow}
          addOpen={addOpen}
          onAddOpenChange={setAddOpen}
          appTitle={app.data?.name}
        />
      )}
    </section>
  );
}

/** Title text that only shows its hover tooltip when actually ellipsized. */

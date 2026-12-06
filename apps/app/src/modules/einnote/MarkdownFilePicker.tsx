import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useEinnoteTree } from "~/api/hooks";

export function MarkdownFilePicker({
  sourceId,
  onRegister,
  pending,
}: {
  sourceId: string;
  onRegister: (path: string) => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const [dir, setDir] = useState("");
  const tree = useEinnoteTree(sourceId, dir);
  const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  return (
    <div className="stack">
      <div className="row">
        <strong>{t("modules.einnote.browse")}</strong>
        {dir ? (
          <Button variant="outlined" size="sm" onClick={() => setParentDir(parent, setDir)}>
            {t("modules.einnote.up")}
          </Button>
        ) : null}
      </div>
      {tree.isPending ? <p className="muted">{t("common.loading")}</p> : null}
      {tree.isError ? (
        <p className="alert alert--danger">{t("modules.einnote.browseError")}</p>
      ) : null}
      <ul className="status-list">
        {(tree.data?.entries ?? []).map((entry) => (
          <li className="status-item" key={entry.path}>
            <span>{entry.path}</span>
            {entry.type === "tree" ? (
              <Button variant="outlined" size="sm" onClick={() => setDir(entry.path)}>
                {t("modules.einnote.open")}
              </Button>
            ) : (
              <Button
                variant="outlined"
                size="sm"
                disabled={pending}
                onClick={() => onRegister(entry.path)}
              >
                {t("modules.einnote.register")}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {tree.data?.truncated ? <p className="muted">{t("modules.einnote.truncated")}</p> : null}
    </div>
  );
}

function setParentDir(path: string, setDir: (path: string) => void) {
  setDir(path);
}

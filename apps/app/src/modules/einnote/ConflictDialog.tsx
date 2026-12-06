import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { EinnoteConflict, EinnoteNote } from "~/api/types";

export function ConflictDialog({
  note,
  conflict,
  onResolve,
  pending,
}: {
  note: EinnoteNote;
  conflict: EinnoteConflict;
  onResolve: (resolution: "local" | "remote" | "both") => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const [confirmRemote, setConfirmRemote] = useState(false);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("modules.einnote.conflictTitle")}</CardTitle>
      </CardHeader>
      <CardContent className="stack">
        <p className="muted">{t("modules.einnote.conflictIntro")}</p>
        <div className="stack">
          <section>
            <h4 className="text-base">{t("modules.einnote.localVersion")}</h4>
            <pre className="einnote-conflict-content">{note.mirrorContent}</pre>
          </section>
          <section>
            <h4 className="text-base">{t("modules.einnote.remoteVersion")}</h4>
            <pre className="einnote-conflict-content">{conflict.remoteContent}</pre>
          </section>
        </div>
        <div className="row">
          <Button disabled={pending} onClick={() => onResolve("local")}>
            {t("modules.einnote.chooseLocal")}
          </Button>
          {confirmRemote ? (
            <Button variant="filled" disabled={pending} onClick={() => onResolve("remote")}>
              {t("modules.einnote.confirmRemote")}
            </Button>
          ) : (
            <Button variant="outlined" onClick={() => setConfirmRemote(true)}>
              {t("modules.einnote.chooseRemote")}
            </Button>
          )}
          <Button variant="outlined" disabled={pending} onClick={() => onResolve("both")}>
            {t("modules.einnote.preserveBoth")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

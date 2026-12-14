import { useTranslation } from "react-i18next";
import { useModuleRegistry, useNextcloudConnection } from "~/api/hooks";
import { NextcloudConnect } from "./NextcloudConnect";

export function NextcloudReconnectPrompt({ suppressed = false }: { suppressed?: boolean }) {
  const { t } = useTranslation();
  const registry = useModuleRegistry();
  const required = registry.data?.requiredServices.includes("nextcloud") ?? false;
  const connection = useNextcloudConnection(required && !suppressed);

  if (
    suppressed ||
    !required ||
    connection.isPending ||
    connection.isError ||
    connection.data?.status === "connected"
  ) {
    return null;
  }

  return (
    <section className="nextcloud-reconnect stack" aria-labelledby="nextcloud-reconnect-title">
      <div className="alert alert--danger stack">
        <strong id="nextcloud-reconnect-title">{t("nextcloud.reconnectTitle")}</strong>
        <span>{t("nextcloud.reconnectRequired")}</span>
      </div>
      <NextcloudConnect />
    </section>
  );
}

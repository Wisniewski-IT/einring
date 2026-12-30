import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useLocation } from "react-router";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "~/auth/AuthProvider";
import { NextcloudConnect } from "~/components/NextcloudConnect";
import { config, isDesktop, missingAuthConfig, setApiUrlOverride } from "~/config";
import { isEmbedded } from "~/embedded";
import { useInstanceTagline } from "~/instance";

/** Desktop-only BFF URL override (spec transcribe): the installed app has no dev
 *  proxy, so the server address is user-configurable and persisted per webview. */
function DesktopServerField() {
  const { t } = useTranslation();
  const [value, setValue] = useState(config.apiUrl);
  const [saved, setSaved] = useState(false);
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor="desktop-server-url">{t("auth.serverUrl")}</Label>
      <div className="row">
        <Input
          id="desktop-server-url"
          value={value}
          placeholder="https://einring.example.com"
          onChange={(e) => {
            setValue(e.target.value);
            setSaved(false);
          }}
          className="flex-1"
        />
        <Button
          variant="outlined"
          size="sm"
          onClick={() => {
            setApiUrlOverride(value);
            setSaved(true);
          }}
        >
          {t("auth.serverUrlSave")}
        </Button>
        {window.localStorage.getItem("einring.apiUrl") && (
          <Button
            variant="text"
            size="sm"
            onClick={() => {
              setApiUrlOverride(null);
              setValue(config.apiUrl);
              setSaved(true);
            }}
          >
            {t("auth.serverUrlReset")}
          </Button>
        )}
      </div>
      <p className="muted">{saved ? t("auth.serverUrlSaved") : t("auth.serverUrlHint")}</p>
    </div>
  );
}

export function LoginPage() {
  const { t } = useTranslation();
  const [loginError, setLoginError] = useState<string>();
  const [loginPending, setLoginPending] = useState(false);
  const tagline = useInstanceTagline();
  const { user, loading, login } = useAuth();
  const location = useLocation();
  const returnTo = (location.state as { from?: string } | null)?.from ?? "/";

  if (loading) return <p className="muted">{t("auth.loading")}</p>;
  if (user) return <Navigate to={returnTo} replace />;
  // Embedded: the connect card is the sign-in; there is no Authentik button.
  if (isEmbedded()) return <NextcloudConnect />;

  const title = tagline === undefined ? t("app.tagline") : tagline;

  return (
    <Card className="mx-auto max-w-md">
      {title !== "" && (
        <CardHeader>
          <CardTitle>{title}</CardTitle>
        </CardHeader>
      )}
      <CardContent className="stack">
        {isDesktop && <DesktopServerField />}
        {missingAuthConfig().length > 0 ? (
          <p className="alert alert--danger">
            {t("auth.missingConfig", { keys: missingAuthConfig().join(", ") })}
          </p>
        ) : (
          <div className="row">
            <Button
              disabled={loginPending}
              onClick={() => {
                setLoginError(undefined);
                setLoginPending(true);
                login(returnTo)
                  .catch((e) => setLoginError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setLoginPending(false));
              }}
            >
              {loginPending ? t("auth.loading") : t("auth.login")}
            </Button>
          </div>
        )}
        {loginError && (
          <p className="alert alert--danger">{t("auth.failed", { reason: loginError })}</p>
        )}
      </CardContent>
    </Card>
  );
}

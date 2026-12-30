import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useSaveTranscribeSettings, useTranscribeSettings } from "~/api/hooks";
import type { TranscribeSettingsInput } from "~/api/types";
import { tauriBridge } from "./tauri";

type BackendChoice = "auto" | "local" | "cloud";

/** Module settings (US5): default STT backend, per-user cloud key/endpoint, dictation hotkey. */
export function TranscribeSettingsView() {
  const { t } = useTranslation();
  const settings = useTranscribeSettings(tauriBridge.available);
  const save = useSaveTranscribeSettings();
  const [backend, setBackend] = useState<BackendChoice>("auto");
  const [apiKey, setApiKey] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [hotkey, setHotkey] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (settings.data) {
      setBackend(settings.data.backend);
      setEndpoint(settings.data.cloud.endpoint ?? "");
    }
  }, [settings.data]);

  useEffect(() => {
    if (!tauriBridge.available) return;
    void tauriBridge
      .hotkeyGet()
      .then(setHotkey)
      .catch(() => {});
  }, []);

  const cloud = settings.data?.cloud;

  const persist = async (input: TranscribeSettingsInput) => {
    await save.mutateAsync(input);
    setMessage(t("modules.transcribe.settings.saved"));
  };

  const saveHotkey = async () => {
    try {
      await tauriBridge.hotkeySet(hotkey);
      setMessage(t("modules.transcribe.settings.hotkeySaved"));
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="stack">
      <Card>
        <CardHeader>
          <CardTitle>{t("modules.transcribe.settings.title")}</CardTitle>
          <CardDescription>{t("modules.transcribe.settings.hint")}</CardDescription>
        </CardHeader>
        <CardContent className="stack">
          <div className="flex flex-col gap-1">
            <Label htmlFor="transcribe-settings-backend">
              {t("modules.transcribe.backend.label")}
            </Label>
            <Select
              value={backend}
              onValueChange={(v) => {
                setBackend(v as BackendChoice);
                void persist({ backend: v as BackendChoice }).catch(() => {});
              }}
            >
              <SelectTrigger id="transcribe-settings-backend" className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("modules.transcribe.backend.auto")}</SelectItem>
                <SelectItem value="local">{t("modules.transcribe.backend.local")}</SelectItem>
                <SelectItem value="cloud">{t("modules.transcribe.backend.cloud")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("modules.transcribe.settings.cloudTitle")}</CardTitle>
          <CardDescription>
            {cloud?.deploymentKeyConfigured
              ? t("modules.transcribe.settings.deploymentKey")
              : t("modules.transcribe.settings.noDeploymentKey")}
          </CardDescription>
        </CardHeader>
        <CardContent className="stack">
          <div className="flex flex-col gap-1">
            <Label htmlFor="transcribe-settings-key">
              {t("modules.transcribe.settings.apiKey")}
            </Label>
            <Input
              id="transcribe-settings-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder={
                cloud?.hasOwnCredential
                  ? t("modules.transcribe.settings.apiKeySet")
                  : t("modules.transcribe.settings.apiKeyEmpty")
              }
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="transcribe-settings-endpoint">
              {t("modules.transcribe.settings.endpoint")}
            </Label>
            <Input
              id="transcribe-settings-endpoint"
              value={endpoint}
              placeholder={cloud?.endpoint ?? ""}
              onChange={(e) => setEndpoint(e.target.value)}
            />
            <p className="muted">{t("modules.transcribe.settings.endpointHint")}</p>
          </div>
          <div className="row">
            <Button
              variant="filled"
              size="sm"
              disabled={!apiKey && !endpoint && !cloud?.hasOwnCredential}
              onClick={() =>
                void persist({
                  ...(apiKey ? { apiKey } : {}),
                  ...(endpoint !== (cloud?.endpoint ?? "") ? { endpoint: endpoint || null } : {}),
                }).then(() => setApiKey(""))
              }
            >
              {t("modules.transcribe.settings.save")}
            </Button>
            {cloud?.hasOwnCredential && (
              <Button
                variant="outlined"
                size="sm"
                onClick={() => void persist({ clearCredential: true })}
              >
                {t("modules.transcribe.settings.clearCredential")}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {tauriBridge.available && (
        <Card>
          <CardHeader>
            <CardTitle>{t("modules.transcribe.settings.hotkeyTitle")}</CardTitle>
            <CardDescription>{t("modules.transcribe.settings.hotkeyHint")}</CardDescription>
          </CardHeader>
          <CardContent className="stack">
            <div className="row" style={{ alignItems: "end" }}>
              <div className="flex flex-col gap-1">
                <Label htmlFor="transcribe-settings-hotkey">
                  {t("modules.transcribe.settings.hotkey")}
                </Label>
                <Input
                  id="transcribe-settings-hotkey"
                  value={hotkey}
                  onChange={(e) => setHotkey(e.target.value)}
                  className="w-56"
                />
              </div>
              <Button variant="filled" size="sm" onClick={() => void saveHotkey()}>
                {t("modules.transcribe.settings.save")}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {message && <div className="alert alert--success">{message}</div>}
    </div>
  );
}

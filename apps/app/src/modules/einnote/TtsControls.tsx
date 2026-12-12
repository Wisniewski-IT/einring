import { franc } from "franc-min";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  useEinnoteTtsFetch,
  useEinnoteTtsMutations,
  useEinnoteTtsPreferences,
  useEinnoteTtsVoices,
} from "~/api/hooks";
import type { EinnoteNote, EinnoteTtsVoice } from "~/api/types";
import { extractSpeechBlocks } from "./speechBlocks";
import { type PlaybackSnapshot, TtsPlaybackController } from "./ttsPlayback";

const FRANC_TO_VOICE_LANG: Record<string, string> = {
  deu: "de",
  eng: "en",
  fra: "fr",
  rus: "ru",
};

/** Detects the note language from its speakable text (FR-006); `und` or
 * unmapped results yield undefined — the override exists for that reason. */
export function detectNoteLanguage(text: string): string | undefined {
  const sample = text.slice(0, 4000);
  if (sample.trim().length < 20) return undefined;
  const iso3 = franc(sample);
  return FRANC_TO_VOICE_LANG[iso3];
}

export function resolveVoice(
  voices: EinnoteTtsVoice[],
  preferences: Record<string, string>,
  language: string | undefined,
): EinnoteTtsVoice | undefined {
  if (!language) return undefined;
  const preferred = preferences[language];
  const preferredHit = preferred ? voices.find((v) => v.id === preferred) : undefined;
  return preferredHit ?? voices.find((v) => v.language === language);
}

export function TtsControls({ note }: { note: EinnoteNote }) {
  const { t } = useTranslation();
  const voicesQuery = useEinnoteTtsVoices();
  const prefsQuery = useEinnoteTtsPreferences();
  const mutations = useEinnoteTtsMutations();
  const fetchAudio = useEinnoteTtsFetch();
  const [snapshot, setSnapshot] = useState<PlaybackSnapshot>({
    state: "idle",
    blockIndex: null,
    queueLength: 0,
  });
  const [error, setError] = useState<string | null>(null);
  const [showPassages, setShowPassages] = useState(false);

  const blocks = useMemo(() => extractSpeechBlocks(note.mirrorContent), [note.mirrorContent]);
  const fullText = useMemo(() => blocks.map((b) => b.text).join("\n"), [blocks]);

  const detected = useMemo(() => detectNoteLanguage(fullText), [fullText]);
  const language = note.ttsLanguage ?? detected;
  const voices = voicesQuery.data?.voices ?? [];
  const voice = resolveVoice(voices, prefsQuery.data?.voices ?? {}, language);

  // Editor-bound playback (FR-012): the controller dies with the editor.
  const controllerRef = useRef<TtsPlaybackController | null>(null);
  const voiceId = voice?.id;
  useEffect(() => {
    const controller = new TtsPlaybackController({
      fetchAudio: (text) => {
        if (!voiceId) return Promise.reject(new Error("no voice"));
        return fetchAudio(text, voiceId);
      },
      onChange: (snap) => {
        setSnapshot(snap);
        if (snap.state === "error") setError(t("modules.einnote.tts.error"));
        else if (snap.state !== "idle") setError(null);
      },
    });
    controllerRef.current = controller;
    return () => controller.destroy();
    // Voice identity binds audio generation; language switches intentionally rebuild the queue source.
  }, [voiceId, fetchAudio, t]);

  // Never capture the controller in a render closure — the ref is populated
  // by the effect after the first render, so handlers must read it lazily.
  const playAll = () => {
    setError(null);
    controllerRef.current?.playBlocks(blocks.map((b) => b.text));
  };
  const playBlock = (index: number) => {
    setError(null);
    const block = blocks[index];
    if (block) controllerRef.current?.playBlocks([block.text]);
  };

  const languageOptions = ["de", "en", "fr", "ru"];
  const state = snapshot.state;

  if (voicesQuery.isPending) return null;

  return (
    <div className="stack einnote-tts" data-testid="tts-controls">
      <div className="row">
        {state === "playing" ? (
          <Button variant="outlined" size="sm" onClick={() => controllerRef.current?.pause()}>
            {t("modules.einnote.tts.pause")}
          </Button>
        ) : state === "paused" ? (
          <Button variant="outlined" size="sm" onClick={() => controllerRef.current?.resume()}>
            {t("modules.einnote.tts.resume")}
          </Button>
        ) : (
          <Button
            variant="outlined"
            size="sm"
            disabled={blocks.length === 0 || !voice || state === "loading"}
            onClick={playAll}
          >
            {state === "loading"
              ? t("modules.einnote.tts.loading")
              : t("modules.einnote.tts.playAll")}
          </Button>
        )}
        {state === "playing" || state === "paused" || state === "loading" ? (
          <Button variant="outlined" size="sm" onClick={() => controllerRef.current?.stop()}>
            {t("modules.einnote.tts.stop")}
          </Button>
        ) : null}
        <Button variant="text" size="sm" onClick={() => setShowPassages((v) => !v)}>
          {t("modules.einnote.tts.passages")}
        </Button>
        <Select
          value={note.ttsLanguage ?? "auto"}
          onValueChange={(value) =>
            mutations.setTtsLanguage.mutate({
              id: note.id,
              language: value === "auto" ? null : value,
            })
          }
        >
          <SelectTrigger aria-label={t("modules.einnote.tts.language")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">
              {t("modules.einnote.tts.languageAuto")}
              {detected ? ` (${detected})` : ""}
            </SelectItem>
            {languageOptions.map((lang) => (
              <SelectItem key={lang} value={lang}>
                {t(`modules.einnote.tts.lang_${lang}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {voice && voices.filter((v) => v.language === language).length > 1 ? (
          <Select
            value={voice.id}
            onValueChange={(voiceId) =>
              mutations.saveTtsPreferences.mutate({
                voices: { ...(prefsQuery.data?.voices ?? {}), [language ?? ""]: voiceId },
              })
            }
          >
            <SelectTrigger aria-label={t("modules.einnote.tts.voice")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {voices
                .filter((v) => v.language === language)
                .map((v) => (
                  <SelectItem key={v.id} value={v.id}>
                    {v.label}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
      {blocks.length === 0 ? (
        <p className="muted">{t("modules.einnote.tts.nothingToRead")}</p>
      ) : null}
      {!voice && language && voices.length > 0 ? (
        <p className="muted">{t("modules.einnote.tts.noVoice")}</p>
      ) : null}
      {!voice && !language && blocks.length > 0 ? (
        <p className="muted">{t("modules.einnote.tts.noLanguage")}</p>
      ) : null}
      {error ? <p className="alert alert--danger">{error}</p> : null}
      {showPassages ? (
        <div className="stack" data-testid="tts-passages">
          {blocks.map((block) => (
            <div className="row" key={block.index}>
              <Button
                variant="text"
                size="sm"
                disabled={!voice}
                aria-label={t("modules.einnote.tts.playPassage", { index: block.index + 1 })}
                onClick={() => playBlock(block.index)}
              >
                ▶
              </Button>
              <span className="muted">
                {t(`modules.einnote.tts.kind_${block.kind}`)} — {block.preview}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

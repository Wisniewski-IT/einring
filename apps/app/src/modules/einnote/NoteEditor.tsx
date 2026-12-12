import {
  createEditorState,
  mountEditor,
  openMarkdownText,
  saveMarkdownText,
} from "@openmarkdown-dev/editor/no-renderers";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { EinnoteNote } from "~/api/types";
import { protectedBlockFilter } from "./protectedBlocks";
import { TtsControls } from "./TtsControls";
import "./editor-theme.css";

export function NoteEditor({
  note,
  readOnly,
  onUserChange,
  onClose,
}: {
  note: EinnoteNote;
  readOnly: boolean;
  onUserChange: (content: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onUserChange);
  changeRef.current = onUserChange;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const file = openMarkdownText(note.mirrorContent);
    const state = createEditorState({
      doc: file.text,
      mode: "live",
      editable: !readOnly,
      ariaLabel: note.path,
      extensions: [protectedBlockFilter()],
      height: "auto",
      host: {
        onChange(doc, isUserEdit) {
          if (isUserEdit) changeRef.current(saveMarkdownText(doc, file));
        },
      },
    });
    const editor = mountEditor(parent, state);
    return () => {
      editor.destroy();
      parent.replaceChildren();
    };
  }, [readOnly, note.mirrorContent, note.path]);

  return (
    <div className="stack">
      <div className="row einhub-header">
        <h3 className="text-base">{note.path}</h3>
        <Button type="button" variant="outlined" size="sm" onClick={onClose}>
          {t("modules.einnote.closeEditor")}
        </Button>
      </div>
      <TtsControls note={note} />
      <div ref={hostRef} className="einnote-editor" data-testid="einnote-live-editor" />
    </div>
  );
}

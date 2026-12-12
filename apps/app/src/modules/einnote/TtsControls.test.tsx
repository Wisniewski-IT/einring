import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EinnoteNote } from "~/api/types";
import i18n from "~/i18n";
import { detectNoteLanguage, resolveVoice, TtsControls } from "./TtsControls";

const mocks = vi.hoisted(() => ({
  voices: {
    data: undefined as
      | undefined
      | { voices: { id: string; language: string; label: string; quality: string }[] },
    isPending: false,
  },
  prefs: { data: undefined as undefined | { voices: Record<string, string> } },
  fetchAudio: vi.fn((text: string, voice: string) =>
    Promise.resolve(new Blob([`${voice}:${text}`])),
  ),
  setTtsLanguage: { mutate: vi.fn() },
  saveTtsPreferences: { mutate: vi.fn() },
}));

vi.mock("~/api/hooks", () => ({
  useEinnoteTtsVoices: () => mocks.voices,
  useEinnoteTtsPreferences: () => mocks.prefs,
  useEinnoteTtsMutations: () => ({
    setTtsLanguage: mocks.setTtsLanguage,
    saveTtsPreferences: mocks.saveTtsPreferences,
  }),
  useEinnoteTtsFetch: () => mocks.fetchAudio,
}));

// Same rationale as EinnotePage.test.tsx: radix Select cannot be driven in jsdom.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  type Item = { value: string; label: React.ReactNode };
  function walk(node: React.ReactNode, items: Item[], triggerProps: { ariaLabel?: string }) {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement(child)) return;
      const props = child.props as {
        value?: string;
        children?: React.ReactNode;
        "aria-label"?: string;
      };
      if (typeof props.value === "string")
        items.push({ value: props.value, label: props.children });
      else if (typeof props["aria-label"] === "string")
        triggerProps.ariaLabel = props["aria-label"];
      walk(props.children, items, triggerProps);
    });
  }
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      children: React.ReactNode;
    }) => {
      const items: Item[] = [];
      const triggerProps: { ariaLabel?: string } = {};
      walk(children, items, triggerProps);
      return (
        <select
          aria-label={triggerProps.ariaLabel}
          value={value ?? ""}
          onChange={(e) => onValueChange?.(e.target.value)}
        >
          {items.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      );
    },
    SelectTrigger: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => children,
    SelectItem: () => null,
    SelectValue: () => null,
  };
});

class FakeAudio {
  static instances: FakeAudio[] = [];
  src = "";
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  paused = false;
  constructor() {
    FakeAudio.instances.push(this);
  }
  play() {
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}

vi.stubGlobal("Audio", FakeAudio);
vi.stubGlobal("URL", {
  ...URL,
  createObjectURL: () => "blob:fake",
  revokeObjectURL: () => {},
});

const VOICES = [
  { id: "de-thorsten-low", language: "de", label: "Thorsten", quality: "low" },
  { id: "de-ramona-low", language: "de", label: "Ramona", quality: "low" },
  { id: "en-amy-low", language: "en", label: "Amy", quality: "low" },
];

function note(content: string, extra: Partial<EinnoteNote> = {}): EinnoteNote {
  return {
    id: "n1",
    sourceId: "s1",
    path: "a.md",
    mirrorContent: content,
    mirrorRev: 1,
    mirrorUpdatedAt: "2026-12-12",
    syncState: "synced",
    ttsLanguage: null,
    conflicted: false,
    ...extra,
  };
}

const GERMAN =
  "Das ist ein längerer deutscher Satz, der eindeutig erkennen lässt, in welcher Sprache diese Notiz geschrieben wurde.";
const ENGLISH =
  "This is a longer english sentence that clearly shows which language this note was written in, beyond any doubt.";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.voices.data = { voices: VOICES };
  mocks.voices.isPending = false;
  mocks.prefs.data = { voices: {} };
  mocks.fetchAudio.mockClear();
  mocks.setTtsLanguage.mutate.mockClear();
  FakeAudio.instances = [];
});

describe("detectNoteLanguage", () => {
  it("detects german and english prose", () => {
    expect(detectNoteLanguage(GERMAN)).toBe("de");
    expect(detectNoteLanguage(ENGLISH)).toBe("en");
  });

  it("returns undefined for too-short input", () => {
    expect(detectNoteLanguage("hi")).toBeUndefined();
  });
});

describe("resolveVoice", () => {
  it("prefers the user's per-language choice, then falls back to the first voice", () => {
    expect(resolveVoice(VOICES, { de: "de-ramona-low" }, "de")?.id).toBe("de-ramona-low");
    expect(resolveVoice(VOICES, {}, "de")?.id).toBe("de-thorsten-low");
    expect(resolveVoice(VOICES, {}, "fr")).toBeUndefined();
    expect(resolveVoice(VOICES, {}, undefined)).toBeUndefined();
  });
});

describe("TtsControls", () => {
  it("plays the whole note with the detected language voice (SC-001, SC-003)", async () => {
    render(<TtsControls note={note(GERMAN)} />);
    fireEvent.click(screen.getByRole("button", { name: /read note aloud/i }));
    await waitFor(() => expect(mocks.fetchAudio).toHaveBeenCalled());
    expect(mocks.fetchAudio.mock.calls[0]?.[1]).toBe("de-thorsten-low");
    expect(mocks.fetchAudio.mock.calls[0]?.[0]).toContain("deutscher");
  });

  it("shows nothing-to-read for prose-less notes instead of an error (US1)", () => {
    render(<TtsControls note={note("```\ncode only\n```")} />);
    expect(screen.getByText(/nothing to read/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /read note aloud/i })).toBeDisabled();
  });

  it("shows the no-voice state for languages without an installed voice (SC-004)", () => {
    const french =
      "Ceci est une longue phrase française qui montre clairement dans quelle langue cette note a été écrite.";
    render(<TtsControls note={note(french)} />);
    expect(screen.getByText(/no voice is installed/i)).toBeInTheDocument();
  });

  it("honors the manual language override over detection (SC-003)", async () => {
    render(<TtsControls note={note(GERMAN, { ttsLanguage: "en" })} />);
    fireEvent.click(screen.getByRole("button", { name: /read note aloud/i }));
    await waitFor(() => expect(mocks.fetchAudio).toHaveBeenCalled());
    expect(mocks.fetchAudio.mock.calls[0]?.[1]).toBe("en-amy-low");
  });

  it("offers per-passage playback of single blocks (SC-002)", async () => {
    const content = `First paragraph here with enough words to matter.\n\nSecond paragraph, also with enough words.`;
    render(<TtsControls note={note(content, { ttsLanguage: "en" })} />);
    fireEvent.click(screen.getByRole("button", { name: /passages/i }));
    fireEvent.click(screen.getByRole("button", { name: /play passage 2/i }));
    await waitFor(() => expect(mocks.fetchAudio).toHaveBeenCalled());
    expect(mocks.fetchAudio.mock.calls[0]?.[0]).toContain("Second paragraph");
    expect(mocks.fetchAudio.mock.calls[0]?.[0]).not.toContain("First paragraph");
  });

  it("persists language override changes through the mutation", () => {
    render(<TtsControls note={note(ENGLISH)} />);
    fireEvent.change(screen.getByLabelText(/reading language/i), { target: { value: "de" } });
    expect(mocks.setTtsLanguage.mutate).toHaveBeenCalledWith({ id: "n1", language: "de" });
    fireEvent.change(screen.getByLabelText(/reading language/i), { target: { value: "auto" } });
    expect(mocks.setTtsLanguage.mutate).toHaveBeenCalledWith({ id: "n1", language: null });
  });

  it("pause/resume/stop controls follow the playback state machine", async () => {
    render(<TtsControls note={note(ENGLISH, { ttsLanguage: "en" })} />);
    fireEvent.click(screen.getByRole("button", { name: /read note aloud/i }));
    await waitFor(() => screen.getByRole("button", { name: /^pause$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^pause$/i }));
    await waitFor(() => screen.getByRole("button", { name: /resume/i }));
    fireEvent.click(screen.getByRole("button", { name: /resume/i }));
    await waitFor(() => screen.getByRole("button", { name: /^pause$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^stop$/i }));
    await waitFor(() => screen.getByRole("button", { name: /read note aloud/i }));
  });
});

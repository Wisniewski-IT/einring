import { EditorState } from "@codemirror/state";

export interface ProtectedRange {
  from: number;
  to: number;
  kind: string;
}

function lineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") offsets.push(i + 1);
  return offsets;
}

/** Conservative Markdown constructs the rich editor must preserve byte-for-byte. */
export function computeProtectedBlocks(text: string): ProtectedRange[] {
  const lines = text.split("\n");
  const offsets = lineOffsets(text);
  const ranges: ProtectedRange[] = [];
  const pushBlock = (startLine: number, endLineExclusive: number, kind: string) => {
    const from = offsets[startLine] ?? text.length;
    const to =
      endLineExclusive >= lines.length ? text.length : (offsets[endLineExclusive] ?? text.length);
    if (to > from) ranges.push({ from, to, kind });
  };

  if (lines[0] === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === "---" || lines[i] === "...") {
        pushBlock(0, i + 1, "frontmatter");
        break;
      }
    }
  }

  let htmlStart: number | null = null;
  let directiveStart: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    const htmlLine = /^<\/?[A-Za-z][^>]*>/.test(trimmed) || /^<!--/.test(trimmed);
    if (htmlLine && htmlStart === null) htmlStart = i;
    if (!htmlLine && htmlStart !== null) {
      if (trimmed === "") {
        pushBlock(htmlStart, i + 1, "html");
        htmlStart = null;
      }
    }
    const directive = /^:::[a-zA-Z0-9_-]+/.test(trimmed) || /^```\{?.+\}/.test(trimmed);
    if (directive && directiveStart === null) directiveStart = i;
    if (directiveStart !== null && /^:::\s*$/.test(trimmed)) {
      pushBlock(directiveStart, i + 1, "directive");
      directiveStart = null;
    }
    if (/^\[[^\]]+\]:\s*\S+/.test(line)) pushBlock(i, i + 1, "reference-definition");
    if (/^\[\^[^\]]+\]:/.test(line)) pushBlock(i, i + 1, "footnote-definition");
  }
  if (htmlStart !== null) pushBlock(htmlStart, lines.length, "html");
  if (directiveStart !== null) pushBlock(directiveStart, lines.length, "directive");
  return ranges.sort((a, b) => a.from - b.from);
}

export function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  return aFrom < bTo && bFrom < aTo;
}

/** Prevents edits that touch protected ranges. OpenMarkdown still owns all byte-preserving rendering. */
export function protectedBlockFilter() {
  return EditorState.changeFilter.of((tr) => {
    const ranges = computeProtectedBlocks(tr.startState.doc.toString());
    let blocked = false;
    tr.changes.iterChanges((from, to) => {
      if (ranges.some((r) => rangesOverlap(from, to, r.from, r.to))) blocked = true;
    });
    return !blocked;
  });
}

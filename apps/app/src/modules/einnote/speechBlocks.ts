import { computeProtectedBlocks } from "./protectedBlocks";

export interface SpeechBlock {
  /** Ordinal among speech blocks in reading order. */
  index: number;
  kind: "heading" | "paragraph" | "list" | "blockquote";
  /** Plaintext for synthesis — markup stripped, link text retained (FR-004). */
  text: string;
  /** Short UI preview of the block. */
  preview: string;
  /** Source offsets in the markdown document. */
  from: number;
  to: number;
}

function lineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") offsets.push(i + 1);
  return offsets;
}

/** Strips inline Markdown markup to speakable plaintext (FR-004):
 * bold/italic/strikethrough markers removed, `[text](url)` → `text`,
 * `![alt](src)` → `alt`, inline-code backticks removed, html tags dropped. */
export function stripInlineMarkup(input: string): string {
  let out = input;
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  out = out.replace(/<https?:\/\/[^>]+>/g, "");
  out = out.replace(/<[^>]+>/g, "");
  out = out.replace(/`([^`]*)`/g, "$1");
  out = out.replace(/(\*\*|__)(.*?)\1/g, "$2");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1$2");
  out = out.replace(/(^|[^_])_([^_]+)_/g, "$1$2");
  out = out.replace(/~~(.*?)~~/g, "$1");
  out = out.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  out = out.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return out.replace(/\s+/g, " ").trim();
}

const HEADING = /^\s{0,3}#{1,6}\s+/;
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s+/;
const QUOTE = /^\s{0,3}>\s?/;
const FENCE = /^\s{0,3}(```|~~~)/;
const TABLE_LINE = /^\s{0,3}\|/;
const THEMATIC_BREAK = /^\s{0,3}(?:[-*_]\s*){3,}$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const REF_DEF = /^\s{0,3}\[[^\]]+\]:\s*\S+/;

function isTableSeparator(line: string): boolean {
  return /^\s{0,3}\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");
}

/**
 * Extracts speakable top-level blocks from Markdown source, in reading order.
 * Excluded as non-prose (FR-003): fenced/indented code, frontmatter, html and
 * directive blocks (via the protected-range analysis), reference and footnote
 * definitions, tables and thematic breaks. Consecutive list lines and
 * consecutive quote lines merge into single blocks.
 */
export function extractSpeechBlocks(markdown: string): SpeechBlock[] {
  const lines = markdown.split("\n");
  const offsets = lineOffsets(markdown);
  const protectedRanges = computeProtectedBlocks(markdown);
  const lineProtected = (i: number): boolean => {
    const start = offsets[i] ?? markdown.length;
    return protectedRanges.some((r) => start >= r.from && start < r.to);
  };

  type Pending = { kind: SpeechBlock["kind"]; parts: string[]; from: number; to: number };
  const blocks: SpeechBlock[] = [];
  let pending: Pending | null = null;
  let inFence = false;
  let fenceMarker = "";
  let inTable = false;

  const flush = (endLine: number) => {
    if (!pending) return;
    const text = stripInlineMarkup(pending.parts.join(" "));
    if (text) {
      blocks.push({
        index: blocks.length,
        kind: pending.kind,
        text,
        preview: text.length > 60 ? `${text.slice(0, 57)}…` : text,
        from: pending.from,
        to: endLine >= lines.length ? markdown.length : (offsets[endLine] ?? markdown.length),
      });
    }
    pending = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (inFence) {
      if (FENCE.test(line) && trimmed.startsWith(fenceMarker)) inFence = false;
      continue;
    }
    if (FENCE.test(line)) {
      flush(i);
      inFence = true;
      fenceMarker = trimmed.startsWith("```") ? "```" : "~~~";
      continue;
    }
    if (lineProtected(i)) {
      flush(i);
      continue;
    }
    if (trimmed === "") {
      flush(i);
      inTable = false;
      continue;
    }
    if (TABLE_LINE.test(line) || (inTable && isTableSeparator(line))) {
      // Tables are non-prose for reading purposes (plan open decision).
      flush(i);
      inTable = true;
      continue;
    }
    if (isTableSeparator(line) || THEMATIC_BREAK.test(line) || REF_DEF.test(line)) {
      flush(i);
      continue;
    }
    if (INDENTED_CODE.test(line) && !pending) continue;

    if (HEADING.test(line)) {
      flush(i);
      pending = {
        kind: "heading",
        parts: [line.replace(HEADING, "")],
        from: offsets[i] ?? 0,
        to: 0,
      };
      flush(i + 1);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      if (pending?.kind !== "list") {
        flush(i);
        pending = { kind: "list", parts: [], from: offsets[i] ?? 0, to: 0 };
      }
      pending.parts.push(line.replace(LIST_ITEM, ""));
      continue;
    }
    if (QUOTE.test(line)) {
      if (pending?.kind !== "blockquote") {
        flush(i);
        pending = { kind: "blockquote", parts: [], from: offsets[i] ?? 0, to: 0 };
      }
      pending.parts.push(line.replace(QUOTE, ""));
      continue;
    }
    if (pending?.kind === "list" || pending?.kind === "blockquote") {
      // Lazy continuation of a list/quote block.
      pending.parts.push(line);
      continue;
    }
    if (!pending) pending = { kind: "paragraph", parts: [], from: offsets[i] ?? 0, to: 0 };
    pending.parts.push(line);
  }
  flush(lines.length);
  return blocks;
}

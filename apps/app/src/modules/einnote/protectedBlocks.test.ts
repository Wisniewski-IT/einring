import {
  createEditorState,
  openMarkdownText,
  saveMarkdownText,
} from "@openmarkdown-dev/editor/no-renderers";
import { describe, expect, it } from "vitest";
import { computeProtectedBlocks, protectedBlockFilter, rangesOverlap } from "./protectedBlocks";

describe("computeProtectedBlocks", () => {
  it("detects front matter, html, references and footnotes", () => {
    const text =
      "---\ntitle: x\n---\n\n# ok\n\n<div>\nraw\n</div>\n\n[ref]: https://x.test\n[^a]: note\n";
    const kinds = computeProtectedBlocks(text).map((r) => r.kind);
    expect(kinds).toContain("frontmatter");
    expect(kinds).toContain("html");
    expect(kinds).toContain("reference-definition");
    expect(kinds).toContain("footnote-definition");
  });

  it("keeps ordinary markdown editable", () => {
    expect(computeProtectedBlocks("# Title\n\n- item\n\n**bold**\n")).toEqual([]);
  });

  it("computes overlap inclusively by range intersection", () => {
    expect(rangesOverlap(0, 1, 1, 2)).toBe(false);
    expect(rangesOverlap(0, 2, 1, 2)).toBe(true);
  });
});

describe("OpenMarkdown round-trip and protected enforcement", () => {
  it("saves an unedited document byte-for-byte and permits ordinary edits", () => {
    const source = "---\r\ntitle: x\r\n---\r\n\r\n# Title\r\n\r\nplain\r\n";
    const file = openMarkdownText(source);
    const state = createEditorState({ doc: file.text, extensions: [protectedBlockFilter()] });
    expect(saveMarkdownText(state.doc.toString(), file)).toBe(source);

    const at = state.doc.toString().indexOf("plain") + 2;
    const edited = state.update({ changes: { from: at, insert: "x" } }).state;
    const saved = saveMarkdownText(edited.doc.toString(), file);
    expect(saved).toContain("plxain");
    expect(saved).toContain("---\r\ntitle: x\r\n---");
  });

  it("blocks edits inside protected front matter and html ranges", () => {
    const source = "---\ntitle: x\n---\n\n<div>\nraw\n</div>\n\nplain\n";
    const file = openMarkdownText(source);
    const state = createEditorState({ doc: file.text, extensions: [protectedBlockFilter()] });

    const frontmatterAt = source.indexOf("title") + 2;
    const frontmatterEdit = state.update({ changes: { from: frontmatterAt, insert: "x" } });
    expect(frontmatterEdit.state.doc.toString()).toBe(file.text);

    const htmlAt = source.indexOf("raw") + 1;
    const htmlEdit = state.update({ changes: { from: htmlAt, insert: "x" } });
    expect(htmlEdit.state.doc.toString()).toBe(file.text);

    const ordinaryAt = source.indexOf("plain") + 2;
    const ordinaryEdit = state.update({ changes: { from: ordinaryAt, insert: "x" } });
    expect(ordinaryEdit.state.doc.toString()).not.toBe(file.text);
  });
});

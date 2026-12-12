import { describe, expect, it } from "vitest";
import { extractSpeechBlocks, stripInlineMarkup } from "./speechBlocks";

describe("stripInlineMarkup", () => {
  it("strips formatting markers but keeps the visible text", () => {
    expect(stripInlineMarkup("**bold** and *em* and `code`")).toBe("bold and em and code");
    expect(stripInlineMarkup("a [link text](https://x.test) here")).toBe("a link text here");
    expect(stripInlineMarkup("img ![alt text](img.png) end")).toBe("img alt text end");
    expect(stripInlineMarkup("~~struck~~ text")).toBe("struck text");
    expect(stripInlineMarkup("<b>html</b> gone")).toBe("html gone");
    expect(stripInlineMarkup("fish &amp; chips")).toBe("fish & chips");
  });
});

describe("extractSpeechBlocks", () => {
  it("extracts headings, paragraphs, lists and quotes in reading order", () => {
    const md = [
      "# Title",
      "",
      "First paragraph line",
      "continued here.",
      "",
      "- one",
      "- two",
      "",
      "> quoted text",
      "> more quote",
      "",
      "Final paragraph.",
    ].join("\n");
    const blocks = extractSpeechBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "list",
      "blockquote",
      "paragraph",
    ]);
    expect(blocks[0]?.text).toBe("Title");
    expect(blocks[1]?.text).toBe("First paragraph line continued here.");
    expect(blocks[2]?.text).toBe("one two");
    expect(blocks[3]?.text).toBe("quoted text more quote");
    expect(blocks.map((b) => b.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it("skips fenced code blocks entirely (FR-003)", () => {
    const md = ["Before.", "", "```js", "const x = 1;", "```", "", "After."].join("\n");
    const blocks = extractSpeechBlocks(md);
    expect(blocks.map((b) => b.text)).toEqual(["Before.", "After."]);
  });

  it("skips tilde fences and indented code", () => {
    const md = ["Before.", "", "~~~", "code", "~~~", "", "    indented code", "", "After."].join(
      "\n",
    );
    const blocks = extractSpeechBlocks(md);
    expect(blocks.map((b) => b.text)).toEqual(["Before.", "After."]);
  });

  it("skips frontmatter, html blocks and reference definitions (protected ranges)", () => {
    const md = [
      "---",
      "title: x",
      "---",
      "",
      "Real content.",
      "",
      "<div>html noise</div>",
      "",
      "[ref]: https://x.test",
      "",
      "More content.",
    ].join("\n");
    const blocks = extractSpeechBlocks(md);
    const texts = blocks.map((b) => b.text);
    expect(texts).toContain("Real content.");
    expect(texts).toContain("More content.");
    expect(texts.join(" ")).not.toContain("title");
    expect(texts.join(" ")).not.toContain("html noise");
    expect(texts.join(" ")).not.toContain("ref");
  });

  it("skips tables and thematic breaks as non-prose", () => {
    const md = ["Before.", "", "| a | b |", "|---|---|", "| 1 | 2 |", "", "---", "", "After."].join(
      "\n",
    );
    const blocks = extractSpeechBlocks(md);
    expect(blocks.map((b) => b.text)).toEqual(["Before.", "After."]);
  });

  it("drops blocks that have no speakable text", () => {
    const md = ["Real text.", "", "![](only-image.png)", "", "![]()", "", "More."].join("\n");
    const blocks = extractSpeechBlocks(md);
    expect(blocks.map((b) => b.text)).toEqual(["Real text.", "More."]);
  });

  it("produces an empty result for a prose-less note (FR-001 edge)", () => {
    expect(extractSpeechBlocks("```\ncode only\n```")).toEqual([]);
    expect(extractSpeechBlocks("")).toEqual([]);
  });

  it("provides truncated previews for long blocks", () => {
    const long = `x ${"word ".repeat(30)}`;
    const blocks = extractSpeechBlocks(long);
    expect(blocks[0]?.preview.length).toBeLessThanOrEqual(60);
    expect(blocks[0]?.text.length).toBeGreaterThan(60);
  });
});

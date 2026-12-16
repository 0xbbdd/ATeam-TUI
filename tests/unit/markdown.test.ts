import { describe, expect, it } from "vitest";
import { normalizeEscapedNewlines } from "../../src/orchestrator/agents.js";
import {
  parseInlineMarkdown,
  renderMarkdownLines,
  stringDisplayWidth
} from "../../src/tui/markdown.js";
import { computeComposerCaretOffset } from "../../src/tui/app.js";

describe("markdown rendering and IME caret positioning", () => {
  it("unescapes double-escaped literal \\n and \\t without corrupting genuine multiline examples", () => {
    expect(normalizeEscapedNewlines("Line 1\\nLine 2\\n\\tIndented")).toBe(
      "Line 1\nLine 2\n  Indented"
    );
    const genuineMultiline = "Line 1\nLine 2\nUse `\\n` for newline.\nLine 4";
    expect(normalizeEscapedNewlines(genuineMultiline)).toBe(genuineMultiline);
  });

  it("parses inline markdown spans and renders headings, lists, quotes, rules and code blocks", () => {
    const spans = parseInlineMarkdown("Use **bold**, *italic*, `npm test`, and [docs](https://example.com)");
    expect(spans).toEqual([
      { text: "Use ", style: "plain" },
      { text: "bold", style: "bold" },
      { text: ", ", style: "plain" },
      { text: "italic", style: "italic" },
      { text: ", ", style: "plain" },
      { text: "npm test", style: "code" },
      { text: ", and ", style: "plain" },
      { text: "docs", style: "link" },
      { text: " (https://example.com)", style: "dim" }
    ]);

    const md = [
      "# Title",
      "",
      "- First **item**",
      "> Quoted note",
      "---",
      "```ts",
      "const x = 1;",
      "```"
    ].join("\n");

    const lines = renderMarkdownLines(md, { maxCols: 60, foldLongOutput: true });
    expect(lines.some((l) => l.variant === "heading1" && l.text === "Title")).toBe(true);
    expect(lines.some((l) => l.variant === "list-item" && l.text === "• First item")).toBe(true);
    expect(lines.some((l) => l.variant === "blockquote" && l.text === "▎ Quoted note")).toBe(true);
    expect(lines.some((l) => l.variant === "hr")).toBe(true);
    expect(lines.some((l) => l.variant === "code-header" && l.text.includes("ts"))).toBe(true);
    expect(lines.some((l) => l.variant === "code-line" && l.text.includes("const x = 1;"))).toBe(true);
    expect(lines.some((l) => l.variant === "code-footer")).toBe(true);
  });

  it("folds very long code blocks and tucks long streaming output cleanly", () => {
    const bigCode = ["```py", ...Array.from({ length: 40 }, (_, i) => `print(${i})`), "```"].join("\n");
    const folded = renderMarkdownLines(bigCode, {
      maxCols: 60,
      foldLongOutput: true,
      maxCodeBlockLines: 12
    });
    expect(folded.some((l) => l.variant === "folded" && l.text.includes("folded"))).toBe(true);
    expect(folded.length).toBeLessThan(20);

    const expanded = renderMarkdownLines(bigCode, {
      maxCols: 60,
      foldLongOutput: false,
      maxCodeBlockLines: 12
    });
    expect(expanded.some((l) => l.variant === "folded")).toBe(false);
    expect(expanded.length).toBeGreaterThanOrEqual(42);

    const longStream = Array.from({ length: 95 }, (_, i) => `Stream line #${i + 1}`).join("\n");
    const tucked = renderMarkdownLines(longStream, {
      maxCols: 60,
      foldLongOutput: true,
      isStreaming: true,
      maxTotalLines: 30
    });
    expect(tucked[0]?.variant).toBe("folded");
    expect(tucked[0]?.text).toContain("streaming");
    expect(tucked.at(-1)?.text).toContain("Stream line #95");
  });

  it("computes CJK-accurate display width and IME hardware cursor offsets", () => {
    expect(stringDisplayWidth("abc")).toBe(3);
    expect(stringDisplayWidth("中文")).toBe(4);
    expect(computeComposerCaretOffset("你好world", 20)).toEqual({ colOffset: 9, rowOffset: 0 });
    expect(computeComposerCaretOffset("line1\n中文", 20)).toEqual({ colOffset: 4, rowOffset: 1 });
    expect(computeComposerCaretOffset("abcdefghij", 6)).toEqual({ colOffset: 4, rowOffset: 1 });
  });
});

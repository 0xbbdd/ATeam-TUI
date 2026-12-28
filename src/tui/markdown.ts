import { normalizeEscapedNewlines } from "../orchestrator/agents.js";

export type MarkdownSpanStyle = "plain" | "bold" | "italic" | "code" | "link" | "dim";

export interface MarkdownSpan {
  readonly text: string;
  readonly style: MarkdownSpanStyle;
}

export type MarkdownLineVariant =
  | "paragraph"
  | "heading1"
  | "heading2"
  | "heading3"
  | "code-header"
  | "code-line"
  | "code-footer"
  | "blockquote"
  | "list-item"
  | "hr"
  | "folded";

export interface RenderedMarkdownLine {
  readonly text: string;
  readonly spans: readonly MarkdownSpan[];
  readonly variant: MarkdownLineVariant;
  readonly softWrapped: boolean;
}

export interface MarkdownRenderOptions {
  readonly maxCols: number;
  readonly foldLongOutput?: boolean;
  readonly maxCodeBlockLines?: number;
  readonly maxTotalLines?: number;
  readonly isStreaming?: boolean;
}

const DEFAULT_MAX_CODE_LINES = 24;
const DEFAULT_MAX_TOTAL_LINES = 80;

const markdownGraphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme"
});

/**
 * Computes terminal display column width for a single Unicode code point,
 * properly counting CJK / full-width characters as 2 columns so wrapping
 * and hardware IME cursor positioning stay exact.
 */
export function unicodeCharWidth(char: string): number {
  const code = char.codePointAt(0);
  if (code === undefined) return 0;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3040 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function graphemeDisplayWidth(segment: string): number {
  if (segment.length === 0) return 0;
  if (/^[\p{Control}\p{Mark}\p{Format}]+$/u.test(segment)) return 0;
  if (segment.includes("\ufe0e")) return 1;
  if (
    /\p{Emoji_Presentation}/u.test(segment) ||
    (/\p{Extended_Pictographic}/u.test(segment) && segment.includes("\ufe0f")) ||
    /^[\u{1F1E6}-\u{1F1FF}]{2}$/u.test(segment)
  ) {
    return 2;
  }
  return unicodeCharWidth(segment);
}

export function stringDisplayWidth(value: string): number {
  let width = 0;
  for (const { segment } of markdownGraphemeSegmenter.segment(value)) {
    width += graphemeDisplayWidth(segment);
  }
  return width;
}

/**
 * Parses inline markdown syntax (`**bold**`, `*italic*`, `` `code` ``, `[label](url)`)
 * into styled spans without dropping characters or throwing on unclosed delimiters
 * during live streaming.
 */
export function parseInlineMarkdown(raw: string): MarkdownSpan[] {
  if (raw.length === 0) return [];
  const spans: MarkdownSpan[] = [];
  let i = 0;
  let plain = "";

  const flushPlain = (): void => {
    if (plain.length > 0) {
      spans.push({ text: plain, style: "plain" });
      plain = "";
    }
  };

  while (i < raw.length) {
    const ch = raw[i]!;

    // Inline code: `...`
    if (ch === "`") {
      const end = raw.indexOf("`", i + 1);
      if (end > i + 1) {
        flushPlain();
        spans.push({ text: raw.slice(i + 1, end), style: "code" });
        i = end + 1;
        continue;
      }
    }

    // Bold: **...** or __...__
    if ((ch === "*" && raw[i + 1] === "*") || (ch === "_" && raw[i + 1] === "_")) {
      const marker = raw.slice(i, i + 2);
      const end = raw.indexOf(marker, i + 2);
      if (end > i + 2) {
        flushPlain();
        spans.push({ text: raw.slice(i + 2, end), style: "bold" });
        i = end + 2;
        continue;
      }
    }

    // Markdown link: [label](url)
    if (ch === "[") {
      const closeBracket = raw.indexOf("]", i + 1);
      if (closeBracket > i + 1 && raw[closeBracket + 1] === "(") {
        const closeParen = raw.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = raw.slice(i + 1, closeBracket);
          const url = raw.slice(closeBracket + 2, closeParen);
          flushPlain();
          spans.push({ text: label, style: "link" });
          if (url !== label && !url.startsWith("file://")) {
            spans.push({ text: ` (${url})`, style: "dim" });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Italic: *...* (single asterisk, not whitespace-padded)
    if (ch === "*" && raw[i + 1] !== "*" && raw[i + 1] !== " ") {
      const end = raw.indexOf("*", i + 1);
      if (end > i + 1 && raw[end - 1] !== " ") {
        flushPlain();
        spans.push({ text: raw.slice(i + 1, end), style: "italic" });
        i = end + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return spans;
}

/**
 * Wraps styled inline spans into terminal rows that fit strictly inside `maxCols`.
 */
function wrapSpans(
  spans: readonly MarkdownSpan[],
  maxCols: number,
  variant: MarkdownLineVariant,
  firstPrefix?: MarkdownSpan,
  continuationPrefix?: MarkdownSpan
): RenderedMarkdownLine[] {
  const limit = Math.max(8, maxCols);
  const firstPrefixWidth = firstPrefix ? stringDisplayWidth(firstPrefix.text) : 0;
  const contPrefixWidth = continuationPrefix
    ? stringDisplayWidth(continuationPrefix.text)
    : 0;

  const lines: RenderedMarkdownLine[] = [];
  let currentSpans: MarkdownSpan[] = firstPrefix ? [firstPrefix] : [];
  let currentWidth = firstPrefixWidth;
  let softWrapped = false;

  const pushLine = (): void => {
    const text = currentSpans.map((s) => s.text).join("");
    lines.push({
      text,
      spans: currentSpans,
      variant,
      softWrapped
    });
    currentSpans = continuationPrefix ? [continuationPrefix] : [];
    currentWidth = contPrefixWidth;
    softWrapped = true;
  };

  const appendCluster = (cluster: string, style: MarkdownSpanStyle): void => {
    const w = graphemeDisplayWidth(cluster);
    if (currentWidth + w > limit && currentWidth > (softWrapped ? contPrefixWidth : firstPrefixWidth)) {
      pushLine();
    }
    const last = currentSpans[currentSpans.length - 1];
    if (last && last.style === style) {
      currentSpans[currentSpans.length - 1] = {
        text: `${last.text}${cluster}`,
        style
      };
    } else {
      currentSpans.push({ text: cluster, style });
    }
    currentWidth += w;
  };

  for (const span of spans) {
    if (markdownGraphemeSegmenter) {
      for (const part of markdownGraphemeSegmenter.segment(span.text)) {
        appendCluster(part.segment, span.style);
      }
    } else {
      for (const ch of span.text) {
        appendCluster(ch, span.style);
      }
    }
  }

  if (
    currentSpans.length > 0 &&
    (lines.length === 0 ||
      currentWidth > (softWrapped ? contPrefixWidth : firstPrefixWidth))
  ) {
    const text = currentSpans.map((s) => s.text).join("");
    lines.push({
      text,
      spans: currentSpans,
      variant,
      softWrapped
    });
  }

  if (lines.length === 0) {
    lines.push({
      text: firstPrefix?.text ?? "",
      spans: firstPrefix ? [firstPrefix] : [],
      variant,
      softWrapped: false
    });
  }

  return lines;
}

/**
 * Renders an LLM/Markdown message into styled, terminal-width-safe lines,
 * handling literal `\n` escapes, headings, lists, blockquotes, fenced code blocks,
 * horizontal rules, inline emphasis, and graceful folding of very long outputs.
 */
export function renderMarkdownLines(
  rawText: string,
  options: MarkdownRenderOptions
): RenderedMarkdownLine[] {
  const limit = Math.max(12, options.maxCols);
  const normalized = normalizeEscapedNewlines(rawText).replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const out: RenderedMarkdownLine[] = [];

  const foldEnabled = options.foldLongOutput === true;
  const maxCodeLines = options.maxCodeBlockLines ?? DEFAULT_MAX_CODE_LINES;
  const maxTotalLines = options.maxTotalLines ?? DEFAULT_MAX_TOTAL_LINES;

  let inCodeBlock = false;
  let codeLang = "";
  let codeLines: string[] = [];

  const flushCodeBlock = (closed: boolean): void => {
    const barWidth = Math.max(8, Math.min(limit - 2, 48));
    const headerLabel = codeLang ? `╭─ ${codeLang} ` : "╭─ code ";
    const headerBar = `${headerLabel}${"─".repeat(Math.max(2, barWidth - stringDisplayWidth(headerLabel)))}`;
    out.push({
      text: headerBar,
      spans: [{ text: headerBar, style: "dim" }],
      variant: "code-header",
      softWrapped: false
    });

    const emitCodeRow = (codeLine: string): void => {
      const wrapped = wrapSpans(
        [{ text: codeLine, style: "code" }],
        limit,
        "code-line",
        { text: "│ ", style: "dim" },
        { text: "│ ", style: "dim" }
      );
      out.push(...wrapped);
    };

    if (foldEnabled && codeLines.length > maxCodeLines) {
      const headCount = Math.max(4, Math.floor(maxCodeLines * 0.65));
      const tailCount = Math.max(3, maxCodeLines - headCount);
      const hidden = codeLines.length - headCount - tailCount;
      for (const line of codeLines.slice(0, headCount)) {
        emitCodeRow(line);
      }
      const foldNote = `│ ⋯ ${hidden} code lines folded (Ctrl+L to expand)`;
      out.push({
        text: foldNote,
        spans: [{ text: foldNote, style: "dim" }],
        variant: "folded",
        softWrapped: false
      });
      for (const line of codeLines.slice(codeLines.length - tailCount)) {
        emitCodeRow(line);
      }
    } else {
      for (const line of codeLines) {
        emitCodeRow(line);
      }
    }

    if (closed) {
      const footerBar = `╰${"─".repeat(Math.max(4, barWidth - 1))}`;
      out.push({
        text: footerBar,
        spans: [{ text: footerBar, style: "dim" }],
        variant: "code-footer",
        softWrapped: false
      });
    }

    codeLang = "";
    codeLines = [];
  };

  for (const raw of rawLines) {
    const fenceMatch = raw.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeLang = fenceMatch[1] ?? "";
        codeLines = [];
      } else {
        inCodeBlock = false;
        flushCodeBlock(true);
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(raw);
      continue;
    }

    if (raw.trim().length === 0) {
      out.push({
        text: "",
        spans: [],
        variant: "paragraph",
        softWrapped: false
      });
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(raw)) {
      const rule = "─".repeat(Math.max(8, Math.min(limit, 56)));
      out.push({
        text: rule,
        spans: [{ text: rule, style: "dim" }],
        variant: "hr",
        softWrapped: false
      });
      continue;
    }

    // Headings
    const headingMatch = raw.match(/^(#{1,3})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2]!;
      const variant: MarkdownLineVariant =
        level === 1 ? "heading1" : level === 2 ? "heading2" : "heading3";
      const spans = parseInlineMarkdown(content);
      out.push(...wrapSpans(spans, limit, variant));
      continue;
    }

    // Blockquote
    const quoteMatch = raw.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      const spans = parseInlineMarkdown(quoteMatch[1] ?? "");
      out.push(
        ...wrapSpans(
          spans,
          limit,
          "blockquote",
          { text: "▎ ", style: "dim" },
          { text: "▎ ", style: "dim" }
        )
      );
      continue;
    }

    // Unordered list item
    const bulletMatch = raw.match(/^(\s*)[-*+]\s+(.+)$/);
    if (bulletMatch) {
      const indentSpaces = Math.min(6, bulletMatch[1]?.length ?? 0);
      const indent = " ".repeat(indentSpaces);
      const spans = parseInlineMarkdown(bulletMatch[2]!);
      out.push(
        ...wrapSpans(
          spans,
          limit,
          "list-item",
          { text: `${indent}• `, style: "bold" },
          { text: `${indent}  `, style: "plain" }
        )
      );
      continue;
    }

    // Ordered list item
    const orderedMatch = raw.match(/^(\s*)(\d+)\.\s+(.+)$/);
    if (orderedMatch) {
      const indentSpaces = Math.min(6, orderedMatch[1]?.length ?? 0);
      const indent = " ".repeat(indentSpaces);
      const numLabel = `${indent}${orderedMatch[2]}. `;
      const spans = parseInlineMarkdown(orderedMatch[3]!);
      out.push(
        ...wrapSpans(
          spans,
          limit,
          "list-item",
          { text: numLabel, style: "bold" },
          { text: " ".repeat(stringDisplayWidth(numLabel)), style: "plain" }
        )
      );
      continue;
    }

    // Regular paragraph line
    const spans = parseInlineMarkdown(raw);
    out.push(...wrapSpans(spans, limit, "paragraph"));
  }

  // Unclosed code block (common during live streaming)
  if (inCodeBlock) {
    flushCodeBlock(false);
  }

  if (out.length === 0) {
    return [{ text: "", spans: [], variant: "paragraph", softWrapped: false }];
  }

  // Fold excessively long non-streaming OR streaming output so it never turns
  // into a dizzying scrolling wall of hundreds of lines.
  if (foldEnabled && out.length > maxTotalLines) {
    if (options.isStreaming) {
      const keepTail = Math.max(12, maxTotalLines - 2);
      const hidden = out.length - keepTail;
      const notice = `⋯ streaming (${hidden} earlier lines tucked · Ctrl+L to expand all)`;
      return [
        {
          text: notice,
          spans: [{ text: notice, style: "dim" }],
          variant: "folded",
          softWrapped: false
        },
        ...out.slice(out.length - keepTail)
      ];
    }
    const headCount = Math.max(12, Math.floor(maxTotalLines * 0.55));
    const tailCount = Math.max(8, maxTotalLines - headCount - 1);
    const hidden = out.length - headCount - tailCount;
    const notice = `⋯ ${hidden} lines folded (press Ctrl+L to expand full output)`;
    return [
      ...out.slice(0, headCount),
      {
        text: notice,
        spans: [{ text: notice, style: "dim" }],
        variant: "folded",
        softWrapped: false
      },
      ...out.slice(out.length - tailCount)
    ];
  }

  return out;
}

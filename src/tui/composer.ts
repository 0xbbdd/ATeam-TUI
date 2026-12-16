import { stringDisplayWidth } from "./markdown.js";

export interface ComposerState {
  readonly draft: string;
  readonly cursor: number;
}

export interface ComposerVisualLine {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ComposerLayout {
  readonly lines: readonly ComposerVisualLine[];
  readonly caretRow: number;
  readonly caretCol: number;
  /** Grapheme cluster directly under the caret, or empty string if at line/draft end. */
  readonly caretGrapheme: string;
  /** Offset of caret within `lines[caretRow].text`. */
  readonly caretIndexInLine: number;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme"
});

export interface GraphemeSpan {
  readonly segment: string;
  readonly start: number;
  readonly end: number;
}

export function segmentGraphemes(text: string): GraphemeSpan[] {
  const spans: GraphemeSpan[] = [];
  for (const item of graphemeSegmenter.segment(text)) {
    spans.push({
      segment: item.segment,
      start: item.index,
      end: item.index + item.segment.length
    });
  }
  return spans;
}

/** Clamps a cursor index to a valid grapheme cluster boundary within `text`. */
export function clampCursorToGrapheme(text: string, cursor: number): number {
  const clamped = Math.max(0, Math.min(text.length, cursor));
  if (clamped === 0 || clamped === text.length) return clamped;
  for (const span of segmentGraphemes(text)) {
    if (clamped === span.start) return clamped;
    if (clamped > span.start && clamped < span.end) return span.end;
  }
  return text.length;
}

export function prevGraphemeOffset(text: string, cursor: number): number {
  const pos = clampCursorToGrapheme(text, cursor);
  if (pos <= 0) return 0;
  let prev = 0;
  for (const span of segmentGraphemes(text)) {
    if (span.start >= pos) break;
    prev = span.start;
  }
  return prev;
}

export function nextGraphemeOffset(text: string, cursor: number): number {
  const pos = clampCursorToGrapheme(text, cursor);
  if (pos >= text.length) return text.length;
  for (const span of segmentGraphemes(text)) {
    if (span.start >= pos) return span.end;
  }
  return text.length;
}

export function insertComposerText(
  current: ComposerState,
  text: string
): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  const normalized = text.replace(/\r\n?/g, "\n");
  return {
    draft: current.draft.slice(0, pos) + normalized + current.draft.slice(pos),
    cursor: pos + normalized.length
  };
}

export function deleteComposerGrapheme(
  current: ComposerState,
  backspace: boolean
): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (backspace) {
    if (pos <= 0) return current;
    const from = prevGraphemeOffset(current.draft, pos);
    return {
      draft: current.draft.slice(0, from) + current.draft.slice(pos),
      cursor: from
    };
  }
  if (pos >= current.draft.length) return current;
  const to = nextGraphemeOffset(current.draft, pos);
  return {
    draft: current.draft.slice(0, pos) + current.draft.slice(to),
    cursor: pos
  };
}

export function moveComposerLeft(current: ComposerState): ComposerState {
  return {
    ...current,
    cursor: prevGraphemeOffset(current.draft, current.cursor)
  };
}

export function moveComposerRight(current: ComposerState): ComposerState {
  return {
    ...current,
    cursor: nextGraphemeOffset(current.draft, current.cursor)
  };
}

export function moveComposerLineStart(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos === 0) return current;
  const prevNewline = current.draft.lastIndexOf("\n", pos - 1);
  return { ...current, cursor: prevNewline + 1 };
}

export function moveComposerLineEnd(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  const nextNewline = current.draft.indexOf("\n", pos);
  return {
    ...current,
    cursor: nextNewline === -1 ? current.draft.length : nextNewline
  };
}

export function killComposerToLineStart(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos === 0) return current;
  const prevNewline = current.draft.lastIndexOf("\n", pos - 1);
  const lineStart = prevNewline + 1;
  const cutFrom = pos > lineStart ? lineStart : pos - 1;
  return {
    draft: current.draft.slice(0, cutFrom) + current.draft.slice(pos),
    cursor: cutFrom
  };
}

export function killComposerToLineEnd(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos >= current.draft.length) return current;
  const nextNewline = current.draft.indexOf("\n", pos);
  const lineEnd = nextNewline === -1 ? current.draft.length : nextNewline;
  const cutTo = pos < lineEnd ? lineEnd : pos + 1;
  return {
    draft: current.draft.slice(0, pos) + current.draft.slice(cutTo),
    cursor: pos
  };
}

type CharCategory = "space" | "cjk" | "word" | "punct";

function classifyGrapheme(segment: string): CharCategory {
  if (/^\s+$/.test(segment)) return "space";
  if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(segment)) {
    return "cjk";
  }
  if (/^[a-zA-Z0-9_]+$/.test(segment)) return "word";
  return "punct";
}

export function moveComposerWordLeft(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos === 0) return current;
  const spans = segmentGraphemes(current.draft);
  let idx = spans.findIndex((s) => s.start >= pos);
  if (idx === -1) idx = spans.length;
  idx -= 1;

  while (idx >= 0 && classifyGrapheme(spans[idx]!.segment) === "space") {
    idx -= 1;
  }
  if (idx < 0) return { ...current, cursor: 0 };
  const targetClass = classifyGrapheme(spans[idx]!.segment);
  while (idx > 0 && classifyGrapheme(spans[idx - 1]!.segment) === targetClass) {
    idx -= 1;
  }
  return { ...current, cursor: spans[idx]!.start };
}

export function moveComposerWordRight(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos >= current.draft.length) return current;
  const spans = segmentGraphemes(current.draft);
  let idx = spans.findIndex((s) => s.start >= pos);
  if (idx === -1) return { ...current, cursor: current.draft.length };

  while (idx < spans.length && classifyGrapheme(spans[idx]!.segment) === "space") {
    idx += 1;
  }
  if (idx >= spans.length) return { ...current, cursor: current.draft.length };
  const targetClass = classifyGrapheme(spans[idx]!.segment);
  while (
    idx < spans.length &&
    classifyGrapheme(spans[idx]!.segment) === targetClass
  ) {
    idx += 1;
  }
  return {
    ...current,
    cursor: idx < spans.length ? spans[idx]!.start : current.draft.length
  };
}

export function killComposerPreviousWord(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos === 0) return current;
  if (current.draft[pos - 1] === "\n") {
    return {
      draft: current.draft.slice(0, pos - 1) + current.draft.slice(pos),
      cursor: pos - 1
    };
  }
  const moved = moveComposerWordLeft({ draft: current.draft, cursor: pos });
  const lineStart = current.draft.lastIndexOf("\n", pos - 1) + 1;
  const cutFrom = Math.max(lineStart, moved.cursor);
  return {
    draft: current.draft.slice(0, cutFrom) + current.draft.slice(pos),
    cursor: cutFrom
  };
}

export function killComposerNextWord(current: ComposerState): ComposerState {
  const pos = clampCursorToGrapheme(current.draft, current.cursor);
  if (pos >= current.draft.length) return current;
  if (current.draft[pos] === "\n") {
    return {
      draft: current.draft.slice(0, pos) + current.draft.slice(pos + 1),
      cursor: pos
    };
  }
  const moved = moveComposerWordRight({ draft: current.draft, cursor: pos });
  const nextNewline = current.draft.indexOf("\n", pos);
  const lineEnd = nextNewline === -1 ? current.draft.length : nextNewline;
  const cutTo = Math.min(lineEnd, moved.cursor);
  return {
    draft: current.draft.slice(0, pos) + current.draft.slice(cutTo),
    cursor: pos
  };
}

/**
 * Single source of truth for composer visual line wrapping AND caret placement.
 * Both `<ComposerView />` and Ink's hardware `useCursor()` consume this exact
 * layout, guaranteeing zero drift between displayed CJK/ASCII text and the
 * hardware IME cursor across typing, arrow movement, deletion, and line wraps.
 */
export function layoutComposerLines(
  draft: string,
  cursor: number,
  maxCols: number
): ComposerLayout {
  // Reserve 1 trailing column so the caret at the end of a full line always has
  // a visible cell on the next row rather than overflowing past the right border.
  const limit = Math.max(4, maxCols);
  const pos = clampCursorToGrapheme(draft, cursor);

  const lines: ComposerVisualLine[] = [];
  let lineText = "";
  let lineStart = 0;
  let lineWidth = 0;

  let caretRow = 0;
  let caretCol = 0;
  let caretIndexInLine = 0;
  let caretGrapheme = "";
  let caretPlaced = false;

  const spans = segmentGraphemes(draft);

  for (const span of spans) {
    if (span.segment === "\n") {
      if (!caretPlaced && pos === span.start) {
        caretRow = lines.length;
        caretCol = lineWidth;
        caretIndexInLine = lineText.length;
        caretGrapheme = "";
        caretPlaced = true;
      }
      lines.push({
        text: lineText,
        startOffset: lineStart,
        endOffset: span.start
      });
      lineText = "";
      lineStart = span.end;
      lineWidth = 0;
      continue;
    }

    const w = Math.max(1, stringDisplayWidth(span.segment));
    if (lineWidth > 0 && lineWidth + w > limit) {
      lines.push({
        text: lineText,
        startOffset: lineStart,
        endOffset: span.start
      });
      lineText = "";
      lineStart = span.start;
      lineWidth = 0;
    }

    if (!caretPlaced && pos === span.start) {
      caretRow = lines.length;
      caretCol = lineWidth;
      caretIndexInLine = lineText.length;
      caretGrapheme = span.segment;
      caretPlaced = true;
    }

    lineText += span.segment;
    lineWidth += w;
  }

  // Caret at very end of draft: if current line is already completely full
  // (lineWidth >= limit), advance caret cleanly onto a fresh visual row so
  // hardware cursor & IME stay strictly inside the box!
  if (!caretPlaced) {
    if (lineWidth >= limit) {
      lines.push({
        text: lineText,
        startOffset: lineStart,
        endOffset: draft.length
      });
      lines.push({
        text: "",
        startOffset: draft.length,
        endOffset: draft.length
      });
      caretRow = lines.length - 1;
      caretCol = 0;
      caretIndexInLine = 0;
      caretGrapheme = "";
    } else {
      lines.push({
        text: lineText,
        startOffset: lineStart,
        endOffset: draft.length
      });
      caretRow = lines.length - 1;
      caretCol = lineWidth;
      caretIndexInLine = lineText.length;
      caretGrapheme = "";
    }
  } else {
    lines.push({
      text: lineText,
      startOffset: lineStart,
      endOffset: draft.length
    });
  }

  if (lines.length === 0) {
    lines.push({ text: "", startOffset: 0, endOffset: 0 });
  }

  return {
    lines,
    caretRow,
    caretCol,
    caretGrapheme,
    caretIndexInLine
  };
}

/**
 * Moves the caret vertically by `delta` visual rows (-1 up, +1 down) within
 * the wrapped composer layout, preserving the horizontal display column across
 * mixed CJK (2-column) and ASCII (1-column) text.
 */
export function moveComposerVertical(
  current: ComposerState,
  maxCols: number,
  delta: -1 | 1
): ComposerState {
  const layout = layoutComposerLines(current.draft, current.cursor, maxCols);
  const targetRow = layout.caretRow + delta;
  if (targetRow < 0 || targetRow >= layout.lines.length) {
    return current;
  }
  const targetLine = layout.lines[targetRow]!;
  const desiredCol = layout.caretCol;

  let bestOffset = targetLine.startOffset;
  let bestDist = desiredCol;
  let col = 0;

  for (const span of segmentGraphemes(targetLine.text)) {
    const startDist = Math.abs(col - desiredCol);
    if (startDist <= bestDist) {
      bestDist = startDist;
      bestOffset = targetLine.startOffset + span.start;
    }
    col += Math.max(1, stringDisplayWidth(span.segment));
    const endDist = Math.abs(col - desiredCol);
    if (endDist < bestDist) {
      bestDist = endDist;
      bestOffset = targetLine.startOffset + span.end;
    }
  }

  return { ...current, cursor: bestOffset };
}

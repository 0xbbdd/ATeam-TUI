import type { TranscriptLine } from "./views/chat.js";

export interface MouseClick {
  x: number;
  y: number;
}

export interface MouseEvent {
  kind: "click" | "drag" | "release" | "wheel-up" | "wheel-down";
  x: number;
  y: number;
}

export interface TranscriptPoint {
  readonly lineIndex: number;
  readonly col: number;
}

export interface TranscriptSelection {
  readonly anchor: TranscriptPoint;
  readonly focus: TranscriptPoint;
  readonly dragging: boolean;
}

export interface WrappedLineSegment {
  readonly text: string;
  readonly softWrapped: boolean;
}

export function computeScrollbarGeometry(
  totalLines: number,
  viewportLines: number,
  scrollOffset: number,
  trackHeight: number
): { thumbTop: number; thumbSize: number; scrollable: boolean } {
  const safeTrack = Math.max(1, trackHeight);
  if (totalLines <= viewportLines || totalLines <= 0) {
    return { thumbTop: 0, thumbSize: safeTrack, scrollable: false };
  }
  const maxScroll = totalLines - viewportLines;
  const clamped = Math.max(0, Math.min(maxScroll, scrollOffset));
  const thumbSize = Math.max(
    1,
    Math.min(safeTrack, Math.round((viewportLines / totalLines) * safeTrack))
  );
  const maxThumbTop = Math.max(0, safeTrack - thumbSize);
  const ratioFromTop = (maxScroll - clamped) / maxScroll;
  const thumbTop = Math.round(ratioFromTop * maxThumbTop);
  return { thumbTop, thumbSize, scrollable: true };
}

export function charDisplayWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    code >= 0x1f300
  ) {
    return 2;
  }
  return 1;
}

export function wrapTextLines(
  text: string,
  maxCols: number
): WrappedLineSegment[] {
  const limit = Math.max(8, maxCols);
  const rawLines = text.split("\n");
  const out: WrappedLineSegment[] = [];

  for (const raw of rawLines) {
    if (raw.length === 0) {
      out.push({ text: "", softWrapped: false });
      continue;
    }
    let current = "";
    let width = 0;
    let wrappedWithinRaw = false;
    for (const char of raw) {
      const charWidth = charDisplayWidth(char);
      if (width + charWidth > limit && current.length > 0) {
        out.push({ text: current, softWrapped: wrappedWithinRaw });
        current = char;
        width = charWidth;
        wrappedWithinRaw = true;
      } else {
        current += char;
        width += charWidth;
      }
    }
    if (current.length > 0) {
      out.push({ text: current, softWrapped: wrappedWithinRaw });
    }
  }

  return out.length > 0 ? out : [{ text: "", softWrapped: false }];
}

export function transcriptLinePrefixWidth(kind: TranscriptLine["kind"]): number {
  if (kind === "spacer") return 0;
  if (kind === "user") return 3;
  return 2;
}

export function charIndexAtDisplayColumn(
  text: string,
  displayCol: number
): number {
  if (displayCol <= 0 || text.length === 0) return 0;
  let col = 0;
  let index = 0;
  for (const char of text) {
    const w = charDisplayWidth(char);
    if (col + w > displayCol) {
      return index;
    }
    col += w;
    index += char.length;
  }
  return text.length;
}

export function normalizeTranscriptSelection(
  selection: TranscriptSelection
): { start: TranscriptPoint; end: TranscriptPoint } {
  const { anchor, focus } = selection;
  if (
    anchor.lineIndex < focus.lineIndex ||
    (anchor.lineIndex === focus.lineIndex && anchor.col <= focus.col)
  ) {
    return { start: anchor, end: focus };
  }
  return { start: focus, end: anchor };
}

export function selectionRangeForLine(
  lineIndex: number,
  lineLength: number,
  normalized: { start: TranscriptPoint; end: TranscriptPoint }
): { startCol: number; endCol: number } | null {
  if (
    lineIndex < normalized.start.lineIndex ||
    lineIndex > normalized.end.lineIndex
  ) {
    return null;
  }
  const startCol =
    lineIndex === normalized.start.lineIndex ? normalized.start.col : 0;
  const endCol =
    lineIndex === normalized.end.lineIndex ? normalized.end.col : lineLength;
  if (endCol <= startCol) return null;
  return { startCol, endCol };
}

export function extractSelectedTranscriptText(
  lines: readonly TranscriptLine[],
  selection: TranscriptSelection
): string {
  const { start, end } = normalizeTranscriptSelection(selection);
  if (start.lineIndex === end.lineIndex && start.col === end.col) {
    return "";
  }
  const first = Math.max(0, Math.min(lines.length - 1, start.lineIndex));
  const last = Math.max(first, Math.min(lines.length - 1, end.lineIndex));
  let output = "";
  for (let i = first; i <= last; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const from = i === start.lineIndex ? start.col : 0;
    const to = i === end.lineIndex ? end.col : line.text.length;
    const slice = line.text.slice(
      Math.max(0, Math.min(line.text.length, from)),
      Math.max(0, Math.min(line.text.length, to))
    );
    if (i > first) {
      output += line.softWrappedFromPrev ? "" : "\n";
    }
    output += slice;
  }
  return output;
}

export function parseMouseEvents(input: string): MouseEvent[] {
  const events: MouseEvent[] = [];
  const sgrPattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (const match of input.matchAll(sgrPattern)) {
    const button = Number(match[1]);
    const column = Number(match[2]);
    const row = Number(match[3]);
    const eventType = match[4];
    if (!Number.isInteger(button)) continue;
    const x = column - 1;
    const y = row - 1;
    if (eventType === "m") {
      if ((button & 64) === 0 && (button & 3) === 0) {
        events.push({ kind: "release", x, y });
      }
      continue;
    }
    if ((button & 64) !== 0) {
      events.push({
        kind: (button & 1) === 0 ? "wheel-up" : "wheel-down",
        x,
        y
      });
    } else if ((button & 32) !== 0 && (button & 3) === 0) {
      events.push({ kind: "drag", x, y });
    } else if ((button & 3) === 0) {
      events.push({ kind: "click", x, y });
    }
  }

  // Legacy X10 mouse wheel / button sequences: ESC [ M <cb> <cx> <cy>
  const x10Pattern = /\u001B\[M([\s\S]{3})/g;
  for (const match of input.matchAll(x10Pattern)) {
    const seq = match[1];
    if (!seq || seq.length < 3) continue;
    const cb = seq.charCodeAt(0) - 32;
    const x = seq.charCodeAt(1) - 33;
    const y = seq.charCodeAt(2) - 33;
    if ((cb & 64) !== 0) {
      events.push({
        kind: (cb & 1) === 0 ? "wheel-up" : "wheel-down",
        x,
        y
      });
    } else if ((cb & 32) !== 0 && (cb & 3) === 0) {
      events.push({ kind: "drag", x, y });
    } else if ((cb & 3) === 3) {
      events.push({ kind: "release", x, y });
    } else if ((cb & 3) === 0) {
      events.push({ kind: "click", x, y });
    }
  }

  return events;
}

export function parseMouseClicks(input: string): MouseClick[] {
  return parseMouseEvents(input)
    .filter((event) => event.kind === "click")
    .map(({ x, y }) => ({ x, y }));
}

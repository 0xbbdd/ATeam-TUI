import { describe, expect, it } from "vitest";
import {
  deleteComposerGrapheme,
  insertComposerText,
  killComposerNextWord,
  killComposerPreviousWord,
  killComposerToLineEnd,
  killComposerToLineStart,
  layoutComposerLines,
  moveComposerLeft,
  moveComposerLineEnd,
  moveComposerLineStart,
  moveComposerRight,
  moveComposerVertical,
  moveComposerWordLeft,
  moveComposerWordRight,
  type ComposerState
} from "../../src/tui/composer.js";
import { graphemeDisplayWidth, stringDisplayWidth } from "../../src/tui/markdown.js";

describe("composer CJK, grapheme, and single-source layout behavior", () => {
  it("moves and deletes cleanly across Chinese, CJK Ext B surrogate pairs, ZWJ emoji, and combining marks", () => {
    let state: ComposerState = { draft: "", cursor: 0 };
    state = insertComposerText(state, "你好𠮷👨‍👩‍👧‍👦e\u0301!");

    // Step left across '!' -> 'e\u0301' -> '👨‍👩‍👧‍👦' -> '𠮷' -> '好'
    state = moveComposerLeft(state); // before '!'
    expect(state.draft.slice(state.cursor)).toBe("!");

    state = moveComposerLeft(state); // before 'e\u0301'
    expect(state.draft.slice(state.cursor)).toBe("e\u0301!");

    state = moveComposerLeft(state); // before ZWJ family emoji
    expect(state.draft.slice(state.cursor)).toBe("👨‍👩‍👧‍👦e\u0301!");

    // Forward delete removes the entire ZWJ family emoji in one stroke
    state = deleteComposerGrapheme(state, false);
    expect(state.draft).toBe("你好𠮷e\u0301!");

    // Backspace removes the entire surrogate-pair CJK Ext B character '𠮷'
    state = deleteComposerGrapheme(state, true);
    expect(state.draft).toBe("你好e\u0301!");

    // Backspace removes '好' cleanly
    state = deleteComposerGrapheme(state, true);
    expect(state.draft).toBe("你e\u0301!");

    // Step right skips over combining accent as a single grapheme
    state = moveComposerRight(state);
    expect(state.draft.slice(state.cursor)).toBe("!");
  });

  it("handles CJK script and punctuation boundaries for word movement and Ctrl+W / Alt+D", () => {
    const draft = "你好世界，fix代码！";
    let state: ComposerState = { draft, cursor: draft.length };

    // Jump left: '！' -> '代码' -> 'fix' -> '，' -> '你好世界'
    state = moveComposerWordLeft(state);
    expect(state.draft.slice(state.cursor)).toBe("！");

    state = moveComposerWordLeft(state);
    expect(state.draft.slice(state.cursor)).toBe("代码！");

    state = moveComposerWordLeft(state);
    expect(state.draft.slice(state.cursor)).toBe("fix代码！");

    state = moveComposerWordLeft(state);
    expect(state.draft.slice(state.cursor)).toBe("，fix代码！");

    state = moveComposerWordLeft(state);
    expect(state.cursor).toBe(0);

    // Move right across CJK/punct/latin chunks
    state = moveComposerWordRight(state);
    expect(state.draft.slice(0, state.cursor)).toBe("你好世界");

    state = moveComposerWordRight(state);
    expect(state.draft.slice(0, state.cursor)).toBe("你好世界，");

    // Ctrl+W deletes only punctuation chunk instead of wiping the whole sentence
    const killedPunct = killComposerPreviousWord(state);
    expect(killedPunct.draft).toBe("你好世界fix代码！");
    expect(killedPunct.cursor).toBe(4);

    // Alt+D deletes 'fix' while preserving following Chinese
    const killedLatin = killComposerNextWord(killedPunct);
    expect(killedLatin.draft).toBe("你好世界代码！");
    expect(killedLatin.cursor).toBe(4);
  });

  it("supports Ctrl+A/E/U/K on multiline Chinese drafts", () => {
    const initial: ComposerState = { draft: "第一行中文\n第二行测试", cursor: 8 };
    const start = moveComposerLineStart(initial);
    expect(start.cursor).toBe(6);

    const end = moveComposerLineEnd(start);
    expect(end.cursor).toBe(11);

    const killedBack = killComposerToLineStart(initial);
    expect(killedBack.draft).toBe("第一行中文\n行测试");
    expect(killedBack.cursor).toBe(6);

    const killedForward = killComposerToLineEnd(initial);
    expect(killedForward.draft).toBe("第一行中文\n第二");
    expect(killedForward.cursor).toBe(8);
  });

  it("computes single-source wrapped visual lines and exact CJK caret coordinates", () => {
    // Max 8 columns: each Chinese char is 2 cols -> 4 chars fill row 0 (8 cols)
    const fullRowEnd = layoutComposerLines("你好世界", 4, 8);
    expect(fullRowEnd.lines.map((l) => l.text)).toEqual(["你好世界", ""]);
    expect(fullRowEnd.caretRow).toBe(1);
    expect(fullRowEnd.caretCol).toBe(0);
    expect(fullRowEnd.caretGrapheme).toBe("");

    // Moving cursor left onto '界' stays on row 0 at display col 6
    const onLastChar = layoutComposerLines("你好世界", 3, 8);
    expect(onLastChar.lines.map((l) => l.text)).toEqual(["你好世界"]);
    expect(onLastChar.caretRow).toBe(0);
    expect(onLastChar.caretCol).toBe(6);
    expect(onLastChar.caretGrapheme).toBe("界");
    expect(onLastChar.caretIndexInLine).toBe(3);

    // Wide char that doesn't fit at remaining 1 col wraps cleanly to next row
    const mixedWrap = layoutComposerLines("abcde你好", 6, 6);
    expect(mixedWrap.lines.map((l) => l.text)).toEqual(["abcde", "你好"]);
    expect(mixedWrap.caretRow).toBe(1);
    expect(mixedWrap.caretCol).toBe(2);
    expect(mixedWrap.caretGrapheme).toBe("好");
    expect(mixedWrap.caretIndexInLine).toBe(1);
  });

  it("moves vertically across wrapped Chinese/ASCII lines preserving display column", () => {
    // Row 0: "你好世界" (indices 0..3, width 8), Row 1: "abcdefgh" (indices 4..11, width 8)
    const draft = "你好世界abcdefgh";
    const start: ComposerState = { draft, cursor: 8 }; // row 1, col 4 ('e')
    const up = moveComposerVertical(start, 8, -1);
    const upLayout = layoutComposerLines(up.draft, up.cursor, 8);
    expect(upLayout.caretRow).toBe(0);
    expect(upLayout.caretCol).toBe(4);
    expect(upLayout.caretGrapheme).toBe("世");

    const down = moveComposerVertical(up, 8, 1);
    const downLayout = layoutComposerLines(down.draft, down.cursor, 8);
    expect(downLayout.caretRow).toBe(1);
    expect(downLayout.caretCol).toBe(4);
    expect(downLayout.caretGrapheme).toBe("e");
  });

  it("computes accurate display width for CJK, fullwidth punctuation, ZWJ emoji, and combining marks", () => {
    expect(graphemeDisplayWidth("你")).toBe(2);
    expect(graphemeDisplayWidth("，")).toBe(2);
    expect(graphemeDisplayWidth("𠮷")).toBe(2);
    expect(graphemeDisplayWidth("👨‍👩‍👧‍👦")).toBe(2);
    expect(graphemeDisplayWidth("🚀")).toBe(2);
    expect(graphemeDisplayWidth("e\u0301")).toBe(1);
    expect(stringDisplayWidth("你好，👨‍👩‍👧‍👦e\u0301!")).toBe(10);
  });
});

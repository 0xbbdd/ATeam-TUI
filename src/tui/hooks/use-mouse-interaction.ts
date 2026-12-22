import { measureElement } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../clipboard.js";
import { getElementBounds, isPointInside } from "../workbench-chrome.js";
import {
  charIndexAtDisplayColumn,
  extractSelectedTranscriptText,
  parseMouseEvents,
  transcriptLinePrefixWidth,
  type TranscriptPoint,
  type TranscriptSelection
} from "../mouse.js";
import type { TuiTab } from "../management.js";
import type { TranscriptLine } from "../views/chat.js";
import type {
  ClickRegistration,
  RegisterClick,
  TuiWorkbenchFocus
} from "../views/primitives.js";

export interface MouseStdinStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface UseMouseInteractionOptions {
  stdin: MouseStdinStream;
  mainAreaRef: React.RefObject<unknown>;
  transcriptLinesRef: React.RefObject<unknown>;
  transcriptRenderRef: React.RefObject<{
    lines: readonly TranscriptLine[];
    visibleLines: readonly TranscriptLine[];
    visibleStartIndex: number;
  }>;
  activeTabRef: React.RefObject<TuiTab>;
  focusAreaRef: React.RefObject<TuiWorkbenchFocus>;
  permissionModalOpenRef: React.RefObject<boolean>;
  maxScrollOffsetRef: React.RefObject<number>;
  mountedRef: React.RefObject<boolean>;
  updateFocusArea: (
    update:
      | TuiWorkbenchFocus
      | ((current: TuiWorkbenchFocus) => TuiWorkbenchFocus)
  ) => void;
  setScrollOffset: React.Dispatch<React.SetStateAction<number>>;
  copyToClipboard?: ((text: string) => void) | undefined;
}

export interface UseMouseInteractionResult {
  registerClick: RegisterClick;
  selection: TranscriptSelection | null;
  selectionRef: React.RefObject<TranscriptSelection | null>;
  updateSelection: (next: TranscriptSelection | null) => void;
  copyNotice: string | null;
}

export function useMouseInteraction({
  stdin,
  mainAreaRef,
  transcriptLinesRef,
  transcriptRenderRef,
  activeTabRef,
  focusAreaRef,
  permissionModalOpenRef,
  maxScrollOffsetRef,
  mountedRef,
  updateFocusArea,
  setScrollOffset,
  copyToClipboard
}: UseMouseInteractionOptions): UseMouseInteractionResult {
  const clickRegistrations = useRef(new Map<string, ClickRegistration>());
  const [selection, setSelection] = useState<TranscriptSelection | null>(null);
  const selectionRef = useRef<TranscriptSelection | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyHandlerRef = useRef<(text: string) => void>(
    copyToClipboard ?? ((value) => void copyTextToClipboard(value))
  );
  copyHandlerRef.current =
    copyToClipboard ?? ((value) => void copyTextToClipboard(value));

  useEffect(
    () => () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    []
  );

  const registerClick = useCallback<RegisterClick>((id, ref, onClick) => {
    clickRegistrations.current.set(id, { ref, onClick });
    return () => {
      clickRegistrations.current.delete(id);
    };
  }, []);

  const updateSelection = useCallback(
    (next: TranscriptSelection | null): void => {
      selectionRef.current = next;
      setSelection(next);
    },
    []
  );

  useEffect(() => {
    const resolveTranscriptPoint = (
      x: number,
      y: number,
      clamp: boolean
    ): TranscriptPoint | null => {
      const bounds = getElementBounds(transcriptLinesRef.current);
      const { visibleLines: visible, visibleStartIndex: startIdx } =
        transcriptRenderRef.current;
      if (!bounds || visible.length === 0) return null;
      if (
        !clamp &&
        (x < bounds.x ||
          x >= bounds.x + bounds.width ||
          y < bounds.y ||
          y >= bounds.y + visible.length)
      ) {
        return null;
      }
      const rowOffset = Math.max(
        0,
        Math.min(visible.length - 1, y - bounds.y)
      );
      const line = visible[rowOffset];
      if (!line) return null;
      const prefix = transcriptLinePrefixWidth(line.kind);
      const displayCol = Math.max(0, x - bounds.x - prefix);
      return {
        lineIndex: startIdx + rowOffset,
        col: charIndexAtDisplayColumn(line.text, displayCol)
      };
    };

    const handleData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const event of parseMouseEvents(text)) {
        if (event.kind === "wheel-up" || event.kind === "wheel-down") {
          if (
            activeTabRef.current === "chat" &&
            !permissionModalOpenRef.current &&
            isPointInside(mainAreaRef.current, event)
          ) {
            const delta = event.kind === "wheel-up" ? 3 : -3;
            setScrollOffset((offset) =>
              Math.max(0, Math.min(maxScrollOffsetRef.current, offset + delta))
            );
          }
          continue;
        }
        if (event.kind === "drag") {
          const current = selectionRef.current;
          if (current?.dragging && activeTabRef.current === "chat") {
            const point = resolveTranscriptPoint(event.x, event.y, true);
            if (point) {
              updateSelection({
                anchor: current.anchor,
                focus: point,
                dragging: true
              });
            }
          }
          continue;
        }
        if (event.kind === "release") {
          const current = selectionRef.current;
          if (current?.dragging) {
            const point =
              resolveTranscriptPoint(event.x, event.y, true) ?? current.focus;
            const finalized: TranscriptSelection = {
              anchor: current.anchor,
              focus: point,
              dragging: false
            };
            const copied = extractSelectedTranscriptText(
              transcriptRenderRef.current.lines,
              finalized
            );
            if (copied.length > 0) {
              updateSelection(finalized);
              copyHandlerRef.current(copied);
              setCopyNotice(`✓ Copied ${copied.length} chars`);
              if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
              copyTimerRef.current = setTimeout(() => {
                if (mountedRef.current) setCopyNotice(null);
              }, 2_500);
            } else {
              updateSelection(null);
            }
          }
          continue;
        }
        let matched = false;
        for (const registration of clickRegistrations.current.values()) {
          const element = registration.ref.current;
          if (!element) continue;
          let metrics: ReturnType<typeof measureElement>;
          try {
            metrics = measureElement(element as never);
          } catch {
            continue;
          }
          if (metrics.width <= 0 || metrics.height <= 0) continue;
          if (
            event.x >= metrics.x &&
            event.x < metrics.x + metrics.width &&
            event.y >= metrics.y &&
            event.y < metrics.y + metrics.height
          ) {
            updateSelection(null);
            registration.onClick();
            matched = true;
            break;
          }
        }
        if (matched) continue;

        if (
          focusAreaRef.current !== "main" &&
          isPointInside(mainAreaRef.current, event)
        ) {
          updateFocusArea("main");
        }
        if (
          activeTabRef.current === "chat" &&
          !permissionModalOpenRef.current
        ) {
          const startPoint = resolveTranscriptPoint(event.x, event.y, false);
          if (startPoint) {
            updateSelection({
              anchor: startPoint,
              focus: startPoint,
              dragging: true
            });
          } else if (selectionRef.current !== null) {
            updateSelection(null);
          }
        }
      }
    };
    stdin.on("data", handleData);
    return () => {
      stdin.off("data", handleData);
    };
  }, [
    activeTabRef,
    focusAreaRef,
    mainAreaRef,
    maxScrollOffsetRef,
    mountedRef,
    permissionModalOpenRef,
    setScrollOffset,
    stdin,
    transcriptLinesRef,
    transcriptRenderRef,
    updateFocusArea,
    updateSelection
  ]);

  return {
    registerClick,
    selection,
    selectionRef,
    updateSelection,
    copyNotice
  };
}

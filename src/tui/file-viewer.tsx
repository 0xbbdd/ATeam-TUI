import { Box, Text, measureElement, useInput, useStdin } from "ink";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import type {
  TuiFileController,
  TuiFileEntry,
  TuiFileReadResult
} from "../cli/file-controller.js";
import {
  WorkbenchPaneFooter,
  WorkbenchPaneHeader,
  truncateHead
} from "./workbench-chrome.js";

export interface FileViewerProps {
  controller?: TuiFileController | null;
  root: string;
  focused: boolean;
  height: number;
  width: number;
  onFocus?: () => void;
  onClose?: () => void;
}

interface ViewerMessage {
  kind: "info" | "success" | "error";
  text: string;
}

const EMPTY_MESSAGE: ViewerMessage = { kind: "info", text: "" };

export function FileViewer({
  controller,
  root,
  focused,
  height,
  width,
  onFocus,
  onClose
}: FileViewerProps): React.JSX.Element {
  const { stdin } = useStdin();
  const panelRef = useRef<unknown>(null);
  const closeRef = useRef<unknown>(null);
  const mountedRef = useRef(true);
  const directoryRequestRef = useRef(0);
  const fileRequestRef = useRef(0);
  const [directory, setDirectory] = useState(".");
  const [entries, setEntries] = useState<TuiFileEntry[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [openFile, setOpenFile] = useState<TuiFileReadResult | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [cursor, setCursor] = useState(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [showHidden, setShowHidden] = useState(false);
  const [loadingDirectory, setLoadingDirectory] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<ViewerMessage>(EMPTY_MESSAGE);

  const panelHeight = Math.max(6, Math.floor(height));
  const panelWidth = Math.max(12, Math.floor(width));
  const bodyRows = Math.max(1, panelHeight - 5);
  const rootLabel =
    root.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? root;
  const location = openFile?.path ?? (directory === "." ? "./" : directory);

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );

  const loadDirectory = useCallback(
    async (path: string): Promise<void> => {
      if (!controller) {
        setEntries([]);
        setLoadingDirectory(false);
        setMessage({
          kind: "error",
          text: "File controller is not connected."
        });
        return;
      }

      const request = ++directoryRequestRef.current;
      setLoadingDirectory(true);
      setMessage(EMPTY_MESSAGE);
      try {
        const next = await controller.list(path, { showHidden });
        if (!mountedRef.current || request !== directoryRequestRef.current) {
          return;
        }
        setEntries(next);
        setSelectedIndex((current) =>
          next.length === 0 ? 0 : Math.min(current, next.length - 1)
        );
      } catch (error: unknown) {
        if (!mountedRef.current || request !== directoryRequestRef.current) {
          return;
        }
        setEntries([]);
        setSelectedIndex(0);
        setMessage({ kind: "error", text: errorMessage(error) });
      } finally {
        if (mountedRef.current && request === directoryRequestRef.current) {
          setLoadingDirectory(false);
        }
      }
    },
    [controller, showHidden]
  );

  useEffect(() => {
    if (!controller) {
      void loadDirectory(directory);
      return;
    }
    void loadDirectory(directory);
    return () => {
      directoryRequestRef.current += 1;
    };
  }, [controller, directory, loadDirectory]);

  const openFileByPath = useCallback(
    async (path: string, startEditing = false): Promise<void> => {
      if (!controller) {
        setMessage({
          kind: "error",
          text: "File controller is not connected."
        });
        return;
      }

      const request = ++fileRequestRef.current;
      setLoadingFile(true);
      setMessage(EMPTY_MESSAGE);
      try {
        const next = await controller.read(path);
        if (!mountedRef.current || request !== fileRequestRef.current) return;

        setOpenFile(next);
        setDraft(next.content);
        setCursor(next.content.length);
        setScrollOffset(0);
        if (next.binary) {
          setEditing(false);
          setMessage({ kind: "error", text: "Binary file preview is disabled." });
        } else if (startEditing && next.truncated) {
          setEditing(false);
          setMessage({
            kind: "error",
            text: "Cannot edit a truncated file safely. Increase the read limit."
          });
        } else {
          setEditing(startEditing);
          setMessage(
            startEditing
              ? { kind: "info", text: "EDIT · Ctrl+S saves · Esc cancels." }
              : EMPTY_MESSAGE
          );
        }
      } catch (error: unknown) {
        if (!mountedRef.current || request !== fileRequestRef.current) return;
        setOpenFile(null);
        setEditing(false);
        setMessage({ kind: "error", text: errorMessage(error) });
      } finally {
        if (mountedRef.current && request === fileRequestRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [controller]
  );

  const selectedEntry = entries[selectedIndex];

  const activateSelected = useCallback((): void => {
    if (!selectedEntry) return;
    if (selectedEntry.type === "directory") {
      fileRequestRef.current += 1;
      setDirectory(selectedEntry.path);
      setSelectedIndex(0);
      setOpenFile(null);
      setEditing(false);
      setScrollOffset(0);
      setMessage(EMPTY_MESSAGE);
      return;
    }
    void openFileByPath(selectedEntry.path);
  }, [openFileByPath, selectedEntry]);

  const beginEditing = useCallback((): void => {
    if (openFile) {
      if (openFile.binary) {
        setMessage({ kind: "error", text: "Binary files cannot be edited." });
        return;
      }
      if (openFile.truncated) {
        setMessage({
          kind: "error",
          text: "Cannot edit a truncated file safely."
        });
        return;
      }
      setDraft(openFile.content);
      setCursor(openFile.content.length);
      setScrollOffset(0);
      setEditing(true);
      setMessage({ kind: "info", text: "EDIT · Ctrl+S saves · Esc cancels." });
      return;
    }
    if (selectedEntry?.type === "file") {
      void openFileByPath(selectedEntry.path, true);
    }
  }, [openFile, openFileByPath, selectedEntry]);

  const cancelEditing = useCallback((): void => {
    setDraft(openFile?.content ?? "");
    setCursor(openFile?.content.length ?? 0);
    setEditing(false);
    setMessage({ kind: "info", text: "Edit cancelled." });
  }, [openFile]);

  const saveFile = useCallback(async (): Promise<void> => {
    if (!controller || !openFile || !editing || saving) return;

    setSaving(true);
    setMessage({ kind: "info", text: "Saving…" });
    try {
      const result = await controller.write(openFile.path, draft);
      if (!mountedRef.current) return;
      setOpenFile({
        ...openFile,
        content: draft,
        size: result.bytesWritten,
        truncated: false,
        binary: false
      });
      setEditing(false);
      setMessage({
        kind: "success",
        text: `Saved ${result.path} (${result.bytesWritten} bytes).`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setMessage({ kind: "error", text: `Save failed: ${errorMessage(error)}` });
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [controller, draft, editing, openFile, saving]);

  const refresh = useCallback((): void => {
    if (openFile) {
      void openFileByPath(openFile.path);
      return;
    }
    void loadDirectory(directory);
  }, [directory, loadDirectory, openFile, openFileByPath]);

  const goToParent = useCallback((): void => {
    if (directory === ".") return;
    const parts = directory.split("/").filter(Boolean);
    parts.pop();
    fileRequestRef.current += 1;
    setDirectory(parts.length === 0 ? "." : parts.join("/"));
    setSelectedIndex(0);
    setOpenFile(null);
    setEditing(false);
    setScrollOffset(0);
    setMessage(EMPTY_MESSAGE);
  }, [directory]);

  const closeViewer = useCallback((): void => {
    onClose?.();
  }, [onClose]);

  const editorCursor = useMemo(
    () => cursorLineColumn(draft, cursor),
    [cursor, draft]
  );

  useEffect(() => {
    if (!editing) return;
    setScrollOffset((current) => {
      if (editorCursor.line < current) return editorCursor.line;
      if (editorCursor.line >= current + bodyRows) {
        return Math.max(0, editorCursor.line - bodyRows + 1);
      }
      return current;
    });
  }, [bodyRows, editing, editorCursor.line]);

  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const handleData = (chunk: Buffer | string): void => {
      const input = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const click of parseMouseClicks(input)) {
        if (isClickInside(closeRef.current, click)) {
          onCloseRef.current?.();
          return;
        }
        if (isClickInside(panelRef.current, click)) {
          onFocusRef.current?.();
          return;
        }
      }
    };
    stdin.on("data", handleData);
    return () => {
      stdin.off("data", handleData);
    };
  }, [stdin]);

  useInput(
    (input, key) => {
      if (input.startsWith("\u001B[<")) return;
      if (key.ctrl) {
        const lower = input.toLowerCase();
        if (lower === "b" || lower === "o" || lower === "e" || lower === "t") {
          return;
        }
      }

      if (key.ctrl && input.toLowerCase() === "w") {
        closeViewer();
        return;
      }

      if (editing) {
        if (key.ctrl && input.toLowerCase() === "s") {
          void saveFile();
          return;
        }
        if (key.escape) {
          cancelEditing();
          return;
        }
        if (key.return) {
          insertEditorText(draft, cursor, "\n", setDraft, setCursor);
          return;
        }
        if (key.backspace || key.delete) {
          deleteEditorText(draft, cursor, key.backspace, setDraft, setCursor);
          return;
        }
        if (key.leftArrow) {
          setCursor((current) => Math.max(0, current - 1));
          return;
        }
        if (key.rightArrow) {
          setCursor((current) => Math.min(draft.length, current + 1));
          return;
        }
        if (key.upArrow) {
          setCursor((current) => moveCursorVertically(draft, current, -1));
          return;
        }
        if (key.downArrow) {
          setCursor((current) => moveCursorVertically(draft, current, 1));
          return;
        }
        if (key.home) {
          setCursor(lineStart(draft, cursor));
          return;
        }
        if (key.end) {
          setCursor(lineEnd(draft, cursor));
          return;
        }
        if (input.length > 0 && !key.ctrl && !key.meta) {
          insertEditorText(draft, cursor, input, setDraft, setCursor);
        }
        return;
      }

      if (input === "q" && !key.ctrl && !key.meta) {
        closeViewer();
        return;
      }
      if (
        (input.toLowerCase() === "r" && !key.ctrl && !key.meta) ||
        (key.ctrl && input.toLowerCase() === "r")
      ) {
        refresh();
        return;
      }
      if (key.escape) {
        if (openFile) {
          setOpenFile(null);
          setEditing(false);
          setScrollOffset(0);
          setMessage(EMPTY_MESSAGE);
        } else {
          goToParent();
        }
        return;
      }

      if (openFile) {
        if (key.upArrow) {
          setScrollOffset((current) => Math.max(0, current - 1));
          return;
        }
        if (key.downArrow) {
          setScrollOffset((current) => current + 1);
          return;
        }
        if (input === "e" && !key.ctrl && !key.meta) {
          beginEditing();
          return;
        }
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((current) =>
          entries.length === 0 ? 0 : wrapIndex(current - 1, entries.length)
        );
        return;
      }
      if (key.downArrow) {
        setSelectedIndex((current) =>
          entries.length === 0 ? 0 : wrapIndex(current + 1, entries.length)
        );
        return;
      }
      if (key.leftArrow || key.backspace) {
        goToParent();
        return;
      }
      if (key.return) {
        activateSelected();
        return;
      }
      if (input === "e" && !key.ctrl && !key.meta) {
        beginEditing();
        return;
      }
      if (input === "h" && !key.ctrl && !key.meta) {
        setShowHidden((current) => !current);
      }
    },
    { isActive: focused }
  );

  const content = editing ? draft : (openFile?.content ?? "");
  const contentLines = content.split("\n");
  const maxLineNumberWidth = Math.max(3, String(contentLines.length).length);
  const maxScrollOffset = Math.max(0, contentLines.length - bodyRows);
  const effectiveScrollOffset = Math.min(scrollOffset, maxScrollOffset);
  const visibleLines = contentLines.slice(
    effectiveScrollOffset,
    effectiveScrollOffset + bodyRows
  );
  const listWindowStart = Math.max(0, selectedIndex - bodyRows + 1);
  const visibleEntries = entries.slice(
    listWindowStart,
    listWindowStart + bodyRows
  );

  let defaultHint: string;
  if (!controller) {
    defaultHint = "File controller is not connected.";
  } else if (editing) {
    defaultHint = `EDIT · ${editorCursor.line + 1}:${editorCursor.column + 1} · Ctrl+S save · Esc cancel`;
  } else if (openFile) {
    defaultHint = `${openFile.size} B${openFile.truncated ? " · truncated" : ""} · e edit · Esc back · r refresh · q close`;
  } else {
    defaultHint = `${entries.length} items · ↑/↓ select · Enter open · e edit · h hidden · r refresh · q close`;
  }
  const statusText = message.text || defaultHint;
  const statusColor =
    message.kind === "error"
      ? "red"
      : message.kind === "success"
        ? "green"
        : "gray";

  const innerWidth = Math.max(8, panelWidth - 2);

  return (
    <Box
      ref={panelRef as React.Ref<never>}
      flexDirection="column"
      width={panelWidth}
      height={panelHeight}
      borderStyle="single"
      borderColor="gray"
      borderTop={false}
      borderBottom={false}
      borderRight={false}
      borderLeft
      paddingLeft={1}
      overflow="hidden"
    >
      <WorkbenchPaneHeader
        title="Files"
        {...(loadingDirectory || loadingFile ? { meta: "loading" } : {})}
        focused={focused}
        width={innerWidth}
        actions={
          <Box ref={closeRef as React.Ref<never>}>
            <Text color={focused ? "cyan" : "gray"} bold>
              {" × "}
            </Text>
            <Text dimColor>Ctrl+W</Text>
          </Box>
        }
      />

      <Text dimColor wrap="truncate-middle">
        {rootLabel} / {location}
      </Text>

      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {!controller ? (
          <Text color="red" wrap="truncate-end">
            File controller is not connected.
          </Text>
        ) : openFile ? (
          openFile.binary ? (
            <Text color="yellow" wrap="truncate-end">
              Binary file detected. Preview and editing are disabled.
            </Text>
          ) : contentLines.length === 0 ? (
            <Text dimColor>(empty file)</Text>
          ) : (
            visibleLines.map((line, index) => {
              const lineIndex = effectiveScrollOffset + index;
              return (
                <Text key={lineIndex} wrap="truncate-end">
                  <Text dimColor>
                    {String(lineIndex + 1).padStart(maxLineNumberWidth)} │{" "}
                  </Text>
                  {editing && lineIndex === editorCursor.line ? (
                    <>
                      <Text>{line.slice(0, editorCursor.column)}</Text>
                      <Text inverse>
                        {line.slice(
                          editorCursor.column,
                          editorCursor.column + 1
                        ) || " "}
                      </Text>
                      <Text>{line.slice(editorCursor.column + 1)}</Text>
                    </>
                  ) : (
                    line || " "
                  )}
                </Text>
              );
            })
          )
        ) : loadingDirectory && entries.length === 0 ? (
          <Text dimColor>Loading directory…</Text>
        ) : entries.length === 0 ? (
          <Text dimColor>(empty directory)</Text>
        ) : (
          visibleEntries.map((entry, index) => {
            const entryIndex = listWindowStart + index;
            const selected = entryIndex === selectedIndex;
            return (
              <Box
                key={entry.path}
                width="100%"
                {...(selected
                  ? { backgroundColor: focused ? "blue" as const : "gray" as const }
                  : {})}
              >
                <Text
                  {...(selected ? { color: "black" as const } : {})}
                  bold={selected}
                  wrap="truncate-end"
                >
                  {selected ? "› " : "  "}
                  {entry.type === "directory" ? "▸ " : "· "}
                  {truncateHead(
                    `${entry.name}${entry.type === "directory" ? "/" : ""}`,
                    Math.max(4, innerWidth - 3)
                  )}
                </Text>
              </Box>
            );
          })
        )}
      </Box>

      {message.kind === "error" || message.kind === "success" ? (
        <Text color={statusColor} wrap="truncate-end">
          {truncateHead(statusText, innerWidth)}
        </Text>
      ) : (
        <WorkbenchPaneFooter>
          {truncateHead(statusText, innerWidth)}
        </WorkbenchPaneFooter>
      )}
    </Box>
  );

}

function insertEditorText(
  content: string,
  cursor: number,
  text: string,
  setContent: (value: string) => void,
  setCursor: (value: number) => void
): void {
  setContent(content.slice(0, cursor) + text + content.slice(cursor));
  setCursor(cursor + text.length);
}

function deleteEditorText(
  content: string,
  cursor: number,
  backspace: boolean,
  setContent: (value: string) => void,
  setCursor: (value: number) => void
): void {
  if (backspace && cursor === 0) return;
  if (!backspace && cursor === content.length) return;
  const from = backspace ? cursor - 1 : cursor;
  const to = backspace ? cursor : cursor + 1;
  setContent(content.slice(0, from) + content.slice(to));
  setCursor(backspace ? cursor - 1 : cursor);
}

function cursorLineColumn(
  content: string,
  cursor: number
): { line: number; column: number } {
  const beforeCursor = content.slice(0, cursor);
  const lines = beforeCursor.split("\n");
  return {
    line: lines.length - 1,
    column: lines.at(-1)?.length ?? 0
  };
}

function lineStart(content: string, cursor: number): number {
  return content.lastIndexOf("\n", Math.max(0, cursor - 1)) + 1;
}

function lineEnd(content: string, cursor: number): number {
  const nextBreak = content.indexOf("\n", cursor);
  return nextBreak < 0 ? content.length : nextBreak;
}

function moveCursorVertically(
  content: string,
  cursor: number,
  delta: -1 | 1
): number {
  const currentStart = lineStart(content, cursor);
  const column = cursor - currentStart;

  if (delta < 0) {
    if (currentStart === 0) return cursor;
    const previousEnd = currentStart - 1;
    const previousStart = lineStart(content, previousEnd);
    return Math.min(previousStart + column, previousEnd);
  }

  const currentEnd = lineEnd(content, cursor);
  if (currentEnd === content.length) return cursor;
  const nextStart = currentEnd + 1;
  const nextEnd = lineEnd(content, nextStart);
  return Math.min(nextStart + column, nextEnd);
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface MouseClick {
  x: number;
  y: number;
}

function parseMouseClicks(input: string): MouseClick[] {
  const clicks: MouseClick[] = [];
  const pattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (const match of input.matchAll(pattern)) {
    const button = Number(match[1]);
    const column = Number(match[2]);
    const row = Number(match[3]);
    const eventType = match[4];
    if (
      eventType === "M" &&
      Number.isInteger(button) &&
      (button & 64) === 0 &&
      (button & 3) === 0
    ) {
      clicks.push({ x: column - 1, y: row - 1 });
    }
  }
  return clicks;
}

function isClickInside(element: unknown, click: MouseClick): boolean {
  if (!element) return false;
  try {
    const metrics = measureElement(element as never);
    if (metrics.width <= 0 || metrics.height <= 0) return false;
    return (
      click.x >= metrics.x &&
      click.x < metrics.x + metrics.width &&
      click.y >= metrics.y &&
      click.y < metrics.y + metrics.height
    );
  } catch {
    return false;
  }
}

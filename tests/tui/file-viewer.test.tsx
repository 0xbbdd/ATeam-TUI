import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFileController } from "../../src/cli/file-controller.js";
import { FileViewer } from "../../src/tui/file-viewer.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  cleanup();
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

function frame(instance: ReturnType<typeof render>): string {
  return instance.lastFrame() ?? "";
}

async function waitFor(
  assertion: () => void | Promise<void>,
  timeoutMs = 1_000
): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ateam-file-viewer-"));
  tempDirectories.push(root);
  return root;
}

describe("FileViewer", () => {
  it("browses directories and renders the selected text file with line numbers", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "app.ts"),
      "export const marker = 'viewer-ok';\nsecond line\n"
    );
    const controller = createFileController(root);
    const app = render(
      <FileViewer
        controller={controller}
        root={root}
        focused
        height={18}
        width={72}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("app.ts"));
    expect(frame(app)).toContain("src/");

    app.stdin.write("\u001B[B");
    await new Promise((resolve) => setTimeout(resolve, 10));
    app.stdin.write("\r");

    await waitFor(() => {
      expect(frame(app)).toContain("Files");
      expect(frame(app)).toContain("viewer-ok");
      expect(frame(app)).toMatch(/1\s+│/);
    });
  });

  it("enters edit mode, edits a file, and saves with Ctrl+S", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "edit.txt"), "old");
    const controller = createFileController(root);
    const app = render(
      <FileViewer
        controller={controller}
        root={root}
        focused
        height={18}
        width={72}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("edit.txt"));
    app.stdin.write("e");
    await waitFor(() => expect(frame(app)).toContain("EDIT"));

    app.stdin.write("X");
    await new Promise((resolve) => setTimeout(resolve, 10));
    app.stdin.write("\u0013");

    await waitFor(async () => {
      expect(await readFile(join(root, "edit.txt"), "utf8")).toBe("oldX");
    });
    await waitFor(() => expect(frame(app)).toContain("Saved edit.txt"));
  });

  it("invokes onClose from its close button", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "file.txt"), "content");
    const onClose = vi.fn();
    const app = render(
      <FileViewer
        controller={createFileController(root)}
        root={root}
        focused
        height={16}
        width={64}
        onClose={onClose}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("file.txt"));
    const lines = frame(app).split("\n");
    const rowIndex = lines.findIndex((line) => line.includes("×"));
    const columnIndex = lines[rowIndex]?.indexOf("×") ?? -1;
    expect(rowIndex).toBeGreaterThanOrEqual(0);
    expect(columnIndex).toBeGreaterThanOrEqual(0);

    const column = columnIndex + 1;
    const row = rowIndex + 1;
    app.stdin.write(`\u001B[<0;${column};${row}M\u001B[<0;${column};${row}m`);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("ignores keyboard actions while unfocused", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "file.txt"), "content");
    const onClose = vi.fn();
    const onFocus = vi.fn();
    const app = render(
      <FileViewer
        controller={createFileController(root)}
        root={root}
        focused={false}
        height={16}
        width={64}
        onClose={onClose}
        onFocus={onFocus}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("file.txt"));
    app.stdin.write("q");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onClose).not.toHaveBeenCalled();
    expect(onFocus).not.toHaveBeenCalled();
  });

  it("renders a not-connected state without a controller", async () => {
    const root = await makeRoot();
    const app = render(
      <FileViewer root={root} focused height={14} width={56} />
    );

    await waitFor(() => {
      expect(frame(app)).toContain("File controller is not connected.");
      expect(frame(app)).toContain("Files");
    });
  });

  it("supports mouse navigation, hidden toggle, wheel scrolling, and Edit/Save/Back buttons", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "src"));
    await writeFile(join(root, ".secret"), "hidden-data\n");
    const longContent = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n");
    await writeFile(join(root, "src", "notes.txt"), longContent);
    const onFocus = vi.fn();
    const app = render(
      <FileViewer
        controller={createFileController(root)}
        root={root}
        focused
        height={12}
        width={60}
        onFocus={onFocus}
      />
    );

    const clickMatch = (needle: string): void => {
      const lines = frame(app).split("\n");
      const rowIndex = lines.findIndex((line) => line.includes(needle));
      const colIndex = lines[rowIndex]?.indexOf(needle) ?? -1;
      expect(rowIndex).toBeGreaterThanOrEqual(0);
      expect(colIndex).toBeGreaterThanOrEqual(0);
      const col = colIndex + 1;
      const row = rowIndex + 1;
      app.stdin.write(`\u001B[<0;${col};${row}M\u001B[<0;${col};${row}m`);
    };

    await waitFor(() => expect(frame(app)).toContain("src/"));
    expect(frame(app)).not.toContain(".secret");

    // Click .* to show hidden files.
    clickMatch(".*");
    await waitFor(() => expect(frame(app)).toContain(".secret"));

    // Click src/ directory row to enter it.
    clickMatch("src/");
    await waitFor(() => expect(frame(app)).toContain("notes.txt"));

    // Click notes.txt row to open file preview.
    clickMatch("notes.txt");
    await waitFor(() => {
      expect(frame(app)).toContain("line-1");
      expect(frame(app)).not.toContain("line-15");
    });

    // Wheel down over file preview scrolls down to later lines.
    for (let i = 0; i < 6; i += 1) {
      app.stdin.write("\u001B[<65;10;6M");
    }
    await waitFor(() => expect(frame(app)).toContain("line-15"));

    // Click Edit button, type text, click Save button.
    clickMatch("Edit");
    await waitFor(() => expect(frame(app)).toContain("Save"));
    app.stdin.write("!");
    await new Promise((resolve) => setTimeout(resolve, 15));
    clickMatch("Save");
    await waitFor(async () => {
      expect(await readFile(join(root, "src", "notes.txt"), "utf8")).toBe(
        `${longContent}!`
      );
      expect(frame(app)).toContain("Saved");
      expect(frame(app)).toContain("←");
    });

    // Click ← button to return to src/ directory, then click .. to return to root.
    clickMatch("←");
    await waitFor(() => {
      expect(frame(app)).toContain("notes.txt");
      expect(frame(app)).toContain("..");
    });
    clickMatch("..");
    await waitFor(() => expect(frame(app)).toContain("src/"));
  });
});

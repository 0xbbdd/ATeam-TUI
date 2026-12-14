import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileController } from "../../src/cli/file-controller.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ateam-file-controller-"));
  tempDirectories.push(root);
  return root;
}

describe("TuiFileController", () => {
  it("lists directories first, filters hidden files, and returns POSIX paths", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "src", "nested"), { recursive: true });
    await writeFile(join(root, "z.ts"), "z");
    await writeFile(join(root, "a.ts"), "a");
    await writeFile(join(root, ".hidden"), "hidden");

    const controller = createFileController(root);
    expect(controller.root).toBe(resolve(root));

    const visible = await controller.list();
    expect(visible.map((entry) => entry.name)).toEqual(["src", "a.ts", "z.ts"]);
    expect(visible[0]).toEqual({
      name: "src",
      path: "src",
      type: "directory",
      size: 0
    });
    expect(visible[1]?.path).toBe("a.ts");

    const all = await controller.list(".", { showHidden: true });
    expect(all.map((entry) => entry.name)).toEqual([
      "src",
      ".hidden",
      "a.ts",
      "z.ts"
    ]);

    const nested = await controller.list("src");
    expect(nested).toEqual([
      {
        name: "nested",
        path: "src/nested",
        type: "directory",
        size: 0
      }
    ]);
  });

  it("reads and writes text files relative to the root", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "app.ts"), "hello\nworld");

    const controller = createFileController(root);
    const read = await controller.read("src/app.ts");
    expect(read).toEqual({
      path: "src/app.ts",
      content: "hello\nworld",
      size: 11,
      truncated: false,
      binary: false
    });

    const written = await controller.write("src/app.ts", "updated\n");
    expect(written).toEqual({
      path: "src/app.ts",
      bytesWritten: 8
    });
    expect(await readFile(join(root, "src", "app.ts"), "utf8")).toBe(
      "updated\n"
    );

    const created = await controller.write("src/new.txt", "new file");
    expect(created.path).toBe("src/new.txt");
    expect(await readFile(join(root, "src", "new.txt"), "utf8")).toBe(
      "new file"
    );
  });

  it("blocks parent traversal and symbolic-link escapes", async () => {
    const root = await makeRoot();
    const outside = await mkdtemp(join(tmpdir(), "ateam-file-outside-"));
    tempDirectories.push(outside);
    await writeFile(join(outside, "secret.txt"), "secret");
    await writeFile(join(root, "inside.txt"), "inside");
    await symlink(join(outside, "secret.txt"), join(root, "escape.txt"));
    await symlink(outside, join(root, "escape-dir"));

    const controller = createFileController(root);
    await expect(controller.read("../secret.txt")).rejects.toThrow(/escapes/);
    await expect(controller.write("../pwned.txt", "no")).rejects.toThrow(
      /escapes/
    );
    await expect(controller.read(join(root, "inside.txt"))).rejects.toThrow(
      /relative/
    );
    await expect(controller.read("escape.txt")).rejects.toThrow(
      /symbolic link/
    );
    await expect(controller.read("escape-dir/secret.txt")).rejects.toThrow(
      /symbolic link/
    );
    await expect(controller.list("escape-dir")).rejects.toThrow(
      /symbolic link/
    );

    const visible = await controller.list();
    expect(visible.map((entry) => entry.name)).toEqual(["inside.txt"]);
  });

  it("detects binary content and truncates reads at the configured limit", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "binary.dat"), Buffer.from([0x41, 0x00, 0x42]));
    await writeFile(join(root, "large.txt"), "hello world");

    const controller = createFileController(root);
    const binary = await controller.read("binary.dat");
    expect(binary.binary).toBe(true);
    expect(binary.content).toBe("");
    expect(binary.truncated).toBe(false);

    const truncated = await controller.read("large.txt", { maxBytes: 5 });
    expect(truncated).toEqual({
      path: "large.txt",
      content: "hello",
      size: 11,
      truncated: true,
      binary: false
    });

    await expect(
      controller.read("large.txt", { maxBytes: 0 })
    ).rejects.toThrow(RangeError);
  });
});

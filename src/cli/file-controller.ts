import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  realpath,
  stat
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32
} from "node:path";

export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

export interface TuiFileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
}

export interface TuiFileListOptions {
  showHidden?: boolean;
  includeHidden?: boolean;
}

export interface TuiFileReadOptions {
  maxBytes?: number;
}

export interface TuiFileReadResult {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  binary: boolean;
}

export interface TuiFileWriteResult {
  path: string;
  bytesWritten: number;
}

/**
 * Filesystem boundary for the embedded file viewer. Paths accepted by this
 * controller are relative to `root` and are always returned in POSIX form.
 */
export interface TuiFileController {
  readonly root: string;
  list(
    path?: string,
    options?: TuiFileListOptions | boolean
  ): Promise<TuiFileEntry[]>;
  read(path: string, options?: TuiFileReadOptions): Promise<TuiFileReadResult>;
  write(path: string, content: string): Promise<TuiFileWriteResult>;
}

export function createFileController(root: string): TuiFileController {
  const rootPath = resolve(root);
  let rootRealPath: Promise<string> | undefined;

  const getRootRealPath = (): Promise<string> => {
    rootRealPath ??= realpath(rootPath).catch((error) => {
      rootRealPath = undefined;
      throw error;
    });
    return rootRealPath;
  };

  const resolveExisting = async (
    inputPath: string
  ): Promise<{ canonicalPath: string; relativePath: string }> => {
    const relativePath = normalizeRelativePath(inputPath);
    const lexicalPath = resolve(
      rootPath,
      relativePath.split("/").join(sep)
    );
    assertLexicallyInsideRoot(rootPath, lexicalPath, relativePath);

    const canonicalPath = await realpath(lexicalPath);
    const canonicalRoot = await getRootRealPath();
    assertInsideRoot(canonicalRoot, canonicalPath, relativePath);
    return { canonicalPath, relativePath };
  };

  const resolveWriteTarget = async (inputPath: string): Promise<string> => {
    const relativePath = normalizeRelativePath(inputPath);
    const lexicalPath = resolve(
      rootPath,
      relativePath.split("/").join(sep)
    );
    assertLexicallyInsideRoot(rootPath, lexicalPath, relativePath);
    if (lexicalPath === rootPath) {
      throw new Error("Cannot write to the file root directory.");
    }

    const canonicalRoot = await getRootRealPath();
    const parentPath = dirname(lexicalPath);
    const canonicalParent = await realpath(parentPath);
    assertInsideRoot(canonicalRoot, canonicalParent, relativePath);

    let entry;
    try {
      entry = await lstat(lexicalPath);
    } catch (error: unknown) {
      if (isNodeError(error, "ENOENT")) {
        return join(canonicalParent, basename(lexicalPath));
      }
      throw error;
    }

    if (entry.isSymbolicLink()) {
      let canonicalTarget: string;
      try {
        canonicalTarget = await realpath(lexicalPath);
      } catch {
        throw new Error(
          `Path "${relativePath}" is an unsafe dangling symbolic link.`
        );
      }
      assertInsideRoot(canonicalRoot, canonicalTarget, relativePath);
      const targetInfo = await stat(canonicalTarget);
      if (!targetInfo.isFile()) {
        throw new Error(`Path "${relativePath}" is not a regular file.`);
      }
      return canonicalTarget;
    }

    if (entry.isDirectory()) {
      throw new Error(`Path "${relativePath}" is a directory.`);
    }
    if (!entry.isFile()) {
      throw new Error(`Path "${relativePath}" is not a regular file.`);
    }
    return join(canonicalParent, basename(lexicalPath));
  };

  return {
    root: rootPath,

    async list(
      path = ".",
      options?: TuiFileListOptions | boolean
    ): Promise<TuiFileEntry[]> {
      const directory = await resolveExisting(path);
      const directoryInfo = await stat(directory.canonicalPath);
      if (!directoryInfo.isDirectory()) {
        throw new Error(`Path "${directory.relativePath}" is not a directory.`);
      }

      const showHidden =
        options === true ||
        (typeof options === "object" &&
          (options.showHidden === true || options.includeHidden === true));
      const canonicalRoot = await getRootRealPath();
      const children = await readdir(directory.canonicalPath, {
        withFileTypes: true
      });
      const entries: TuiFileEntry[] = [];

      for (const child of children) {
        if (!showHidden && child.name.startsWith(".")) continue;

        const childPath = joinRelativePath(directory.relativePath, child.name);
        const lexicalChild = join(directory.canonicalPath, child.name);

        if (child.isDirectory()) {
          entries.push({
            name: child.name,
            path: childPath,
            type: "directory",
            size: 0
          });
          continue;
        }

        if (child.isFile()) {
          let childInfo;
          try {
            childInfo = await stat(lexicalChild);
          } catch (error: unknown) {
            if (isNodeError(error, "ENOENT")) continue;
            throw error;
          }
          entries.push({
            name: child.name,
            path: childPath,
            type: "file",
            size: childInfo.size
          });
          continue;
        }

        if (child.isSymbolicLink()) {
          let canonicalChild: string;
          let childInfo;
          try {
            canonicalChild = await realpath(lexicalChild);
            assertInsideRoot(canonicalRoot, canonicalChild, childPath);
            childInfo = await stat(canonicalChild);
          } catch {
            // Do not expose dangling, vanished or escaping links in the browser.
            continue;
          }
          if (childInfo.isDirectory()) {
            entries.push({
              name: child.name,
              path: childPath,
              type: "directory",
              size: 0
            });
          } else if (childInfo.isFile()) {
            entries.push({
              name: child.name,
              path: childPath,
              type: "file",
              size: childInfo.size
            });
          }
        }
      }

      entries.sort((left, right) => {
        if (left.type !== right.type) {
          return left.type === "directory" ? -1 : 1;
        }
        return left.name.localeCompare(right.name);
      });
      return entries;
    },

    async read(
      path: string,
      options: TuiFileReadOptions = {}
    ): Promise<TuiFileReadResult> {
      const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError("maxBytes must be a positive safe integer.");
      }

      const file = await resolveExisting(path);
      const fileInfo = await stat(file.canonicalPath);
      if (!fileInfo.isFile()) {
        throw new Error(`Path "${file.relativePath}" is not a regular file.`);
      }

      const previewBytes = Math.min(
        fileInfo.size,
        Math.max(maxBytes, 8 * 1024)
      );
      const buffer = Buffer.alloc(previewBytes);
      const handle = await open(
        file.canonicalPath,
        constants.O_RDONLY | constants.O_NOFOLLOW
      );
      let bytesRead = 0;
      try {
        while (bytesRead < previewBytes) {
          const result = await handle.read(
            buffer,
            bytesRead,
            previewBytes - bytesRead,
            bytesRead
          );
          if (result.bytesRead === 0) break;
          bytesRead += result.bytesRead;
        }
      } finally {
        await handle.close();
      }

      const data = buffer.subarray(0, bytesRead);
      const binary = looksBinary(data.subarray(0, Math.min(data.length, 8 * 1024)));
      const contentBytes = data.subarray(0, Math.min(data.length, maxBytes));

      return {
        path: file.relativePath,
        content: binary ? "" : contentBytes.toString("utf8"),
        size: fileInfo.size,
        truncated: fileInfo.size > maxBytes,
        binary
      };
    },

    async write(path: string, content: string): Promise<TuiFileWriteResult> {
      const relativePath = normalizeRelativePath(path);
      const target = await resolveWriteTarget(relativePath);
      const handle = await open(
        target,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_TRUNC |
          constants.O_NOFOLLOW,
        0o666
      );
      try {
        await handle.writeFile(content, "utf8");
      } finally {
        await handle.close();
      }
      return {
        path: relativePath,
        bytesWritten: Buffer.byteLength(content, "utf8")
      };
    }
  };
}

function normalizeRelativePath(inputPath: string): string {
  if (inputPath.includes("\0")) {
    throw new Error("File paths cannot contain NUL bytes.");
  }
  if (isAbsolute(inputPath) || win32.isAbsolute(inputPath)) {
    throw new Error("File paths must be relative to the file root.");
  }

  const slashPath = inputPath.replaceAll("\\", "/");
  const normalized = posix.normalize(slashPath);
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    throw new Error(`Path "${inputPath}" escapes the file root.`);
  }
  return normalized.length === 0 ? "." : normalized;
}

function assertLexicallyInsideRoot(
  rootPath: string,
  candidate: string,
  relativePath: string
): void {
  if (!isInside(rootPath, candidate)) {
    throw new Error(`Path "${relativePath}" escapes the file root.`);
  }
}

function assertInsideRoot(
  canonicalRoot: string,
  canonicalCandidate: string,
  relativePath: string
): void {
  if (!isInside(canonicalRoot, canonicalCandidate)) {
    throw new Error(
      `Path "${relativePath}" escapes the file root through a symbolic link.`
    );
  }
}

function isInside(rootPath: string, candidate: string): boolean {
  const pathRelative = relative(rootPath, candidate);
  return (
    pathRelative.length === 0 ||
    (pathRelative !== ".." &&
      !pathRelative.startsWith(`..${sep}`) &&
      !isAbsolute(pathRelative))
  );
}

function joinRelativePath(directory: string, name: string): string {
  return directory === "." ? name : `${directory}/${name}`;
}

function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;

  let suspicious = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return suspicious > Math.max(8, Math.floor(bytes.length * 0.3));
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveExecutable } from "../../src/adapters/doctor.js";
import { getBuiltinHarness } from "../../src/adapters/registry.js";

describe("built-in harness install specs", () => {
  it("uses the official Antigravity installer and a separate update command", () => {
    const agy = getBuiltinHarness("agy");
    expect(agy.install?.command).toBe("bash");
    expect(agy.install?.args.join(" ")).toContain(
      "https://antigravity.google/cli/install.sh"
    );
    expect(agy.update?.command).toBe("agy");
    expect(agy.update?.args).toEqual(["update"]);
  });

  it("uses global npm install and update commands for npm agents", () => {
    const codex = getBuiltinHarness("codex");
    expect(codex.install?.args).toEqual([
      "install",
      "-g",
      "@agentclientprotocol/codex-acp"
    ]);
    expect(codex.update?.args).toEqual(codex.install?.args);
  });

  it("ignores directories when resolving executables", () => {
    const dir = mkdtempSync(join(tmpdir(), "ateam-doctor-dir-"));
    try {
      const fakeBinDir = join(dir, "fake-cli");
      mkdirSync(fakeBinDir);
      expect(resolveExecutable(fakeBinDir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

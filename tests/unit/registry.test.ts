import { describe, expect, it } from "vitest";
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
});

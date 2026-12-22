import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpPermissionRequest } from "../../src/acp/permission.js";
import { AcpPermissionBroker } from "../../src/acp/permission-broker.js";
import { createPermissionHandler } from "../../src/cli/permissions.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

function request(path: string): AcpPermissionRequest {
  return {
    sessionId: "s1",
    toolCall: {
      toolCallId: "c1",
      title: "Edit file",
      kind: "edit",
      status: "pending",
      locations: [{ path }]
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" }
    ]
  };
}

describe("permission policy", () => {
  it("denies configured paths even in allow mode", async () => {
    const handler = createPermissionHandler("allow", {
      cwd: "/workspace",
      config: {
        defaultPolicy: "confirm",
        autoApproveReadOnly: true,
        allowedPaths: [],
        deniedPaths: ["secrets"]
      }
    });
    await expect(handler(request("/workspace/secrets/token.txt"))).resolves.toBe("deny");
  });

  it("denies requests with no locations when an allow-list is configured", async () => {
    const handler = createPermissionHandler("allow", {
      cwd: "/workspace",
      config: {
        defaultPolicy: "confirm",
        autoApproveReadOnly: true,
        allowedPaths: ["src"],
        deniedPaths: []
      }
    });
    const noLocations = request("/workspace/src/index.ts");
    delete noLocations.toolCall.locations;
    await expect(handler(noLocations)).resolves.toBe("deny");
  });

  it("resolves symlinks before checking the allow-list", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateam-permission-"));
    tempDirs.push(root);
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    await mkdir(allowed);
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(outside, join(allowed, "link"));
    const handler = createPermissionHandler("allow", {
      cwd: root,
      config: {
        defaultPolicy: "confirm",
        autoApproveReadOnly: true,
        allowedPaths: ["allowed"],
        deniedPaths: []
      }
    });

    await expect(handler(request(join(allowed, "link", "secret.txt")))).resolves.toBe(
      "deny"
    );
  });

  it("requires paths to be inside an allow-list when configured", async () => {
    const handler = createPermissionHandler("allow", {
      cwd: "/workspace",
      config: {
        defaultPolicy: "confirm",
        autoApproveReadOnly: true,
        allowedPaths: ["src"],
        deniedPaths: []
      }
    });
    await expect(handler(request("/workspace/src/index.ts"))).resolves.toBe("allow");
    await expect(handler(request("/workspace/tests/index.ts"))).resolves.toBe("deny");
  });

  it("handles filenames starting with double dots inside denied and allowed paths", async () => {
    const handler = createPermissionHandler("allow", {
      cwd: "/workspace",
      config: {
        defaultPolicy: "allow",
        autoApproveReadOnly: true,
        allowedPaths: ["src"],
        deniedPaths: ["src/secrets"]
      }
    });
    await expect(handler(request("/workspace/src/..meta"))).resolves.toBe("allow");
    await expect(handler(request("/workspace/src/secrets/..env"))).resolves.toBe("deny");
  });
});

describe("AcpPermissionBroker", () => {
  it("resolves handlers in priority order: AsyncLocalStorage -> request.sessionId -> global -> default", async () => {
    const broker = new AcpPermissionBroker();

    // 4. Default fallback (edit tool is rejected by default).
    await expect(broker.handler(request("/workspace/a.ts"))).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });

    // 3. Global legacy activate() fallback.
    const deactivateGlobal = broker.activate(() => "allow");
    await expect(broker.handler(request("/workspace/a.ts"))).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow" }
    });

    // 2. Exact request.sessionId overrides global fallback.
    const deactivateExact = broker.activateForSession("s1", () => "deny");
    await expect(broker.handler(request("/workspace/a.ts"))).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });

    // 1. AsyncLocalStorage session overrides request.sessionId and global fallback.
    const deactivateAsync = broker.activateForSession("outer-session", () => "allow");
    await expect(
      broker.runWithSession("outer-session", () =>
        broker.handler({ ...request("/workspace/a.ts"), sessionId: "s1" })
      )
    ).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow" }
    });

    deactivateAsync();
    deactivateExact();
    deactivateGlobal();

    // Back to default after deactivation.
    await expect(broker.handler(request("/workspace/a.ts"))).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });
  });
});

import { describe, expect, it } from "vitest";
import type { AcpPermissionRequest } from "../../src/acp/permission.js";
import { createPermissionHandler } from "../../src/cli/permissions.js";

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
});

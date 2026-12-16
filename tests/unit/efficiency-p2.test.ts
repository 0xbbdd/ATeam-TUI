import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  SkillCatalogManager,
  createWebUiPlugin,
  executePtcProgram,
  parseSkillMarkdown,
  validatePluginPackage,
  type ToolContribution,
  type TuiWebBridge
} from "../../src/plugins/index.js";
import { createTuiStore } from "../../src/tui/store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P2 leverage efficiency mechanisms", () => {
  it("parses SKILL.md frontmatter and builds a 30-day usage-decayed budgeted catalog with WindowFreeze", () => {
    const parsed = parseSkillMarkdown(
      [
        "---",
        "name: audit-diffs",
        "description: Audit agent-authored git diffs against acceptance criteria.",
        "tags: [review, git]",
        "---",
        "# Audit Diffs",
        "Run deterministic checks first."
      ].join("\n")
    );
    expect(parsed.name).toBe("audit-diffs");
    expect(parsed.tags).toEqual(["review", "git"]);
    expect(parsed.instructions).toContain("Run deterministic checks first.");

    const skills = Array.from({ length: 18 }, (_, i) =>
      parseSkillMarkdown(
        `---\nname: skill-${i}\ndescription: Detailed workflow checklist number ${i} covering architecture, testing, and deployment verification steps.\n---\nBody ${i}`,
        { id: `skill:${i}` }
      )
    );
    const manager = new SkillCatalogManager({ maxTokens: 220, halfLifeDays: 30 });
    manager.syncSkills(skills);

    const now = Date.now();
    // Heavily used skill-15 recently -> must rank ahead and get full description
    manager.recordUsage("skill:15", now);
    manager.recordUsage("skill:15", now - 86_400_000);
    // Old usage for skill-1 (90 days ago) decays significantly
    manager.recordUsage("skill:1", now - 90 * 86_400_000);

    const catalog1 = manager.getFrozenCatalog(now);
    expect(catalog1.text).toContain("skill-15: Detailed workflow checklist number 15");
    expect(catalog1.fullCount).toBeGreaterThan(0);
    expect(catalog1.nameOnlyCount).toBeGreaterThan(0);
    expect(catalog1.fullCount + catalog1.nameOnlyCount).toBe(18);
    expect(catalog1.estimatedTokens).toBeLessThanOrEqual(260);

    // Mid-window install keeps frozen catalog byte-identical & emits trailing notice
    manager.syncSkills([...skills, parsed]);
    expect(manager.getFrozenCatalog(now).text).toBe(catalog1.text);
    expect(manager.consumeTrailingNotices()[0]).toContain("audit-diffs");
  });

  it("executes PTC run_code programs in an isolated sandbox with structured error envelopes", async () => {
    const tools: ToolContribution[] = [
      {
        kind: "tool",
        id: "t:fetch",
        name: "fetch_item",
        execute: async (args) => {
          const { id } = args as { id: number };
          if (id === 2) throw new Error("item 2 not found");
          return { id, title: `Item #${id}`, rawBlob: "x".repeat(500) };
        }
      }
    ];

    // Batched async program: sibling failure doesn't abort batch; huge rawBlob stays inside sandbox!
    const res = await executePtcProgram(
      `
      const outcomes = await Promise.all([1, 2, 3].map((id) => tools.fetch_item({ id: String(id) })));
      return {
        titles: outcomes.filter((o) => o.ok).map((o) => o.value.title),
        errors: outcomes.filter((o) => !o.ok).map((o) => o.error),
        hasProcess: typeof process !== "undefined"
      };
      `,
      tools
    );

    expect(res.ok).toBe(true);
    expect(res.toolCalls).toBe(3);
    expect(res.failedCalls).toBe(1);
    expect(res.output).toEqual({
      titles: ["Item #1", "Item #3"],
      errors: ["item 2 not found"],
      hasProcess: false
    });
    expect(res.serialized).not.toContain("xxxxxxxx");
  });

  it("validates plugin package contracts and rejects leaked secrets", () => {
    const okDir = makeTempDir("ateam-plug-ok-");
    writeFileSync(
      join(okDir, "plugin.json"),
      JSON.stringify({
        id: "@ateam/demo-miniapp",
        version: "1.2.0",
        apiVersion: PLUGIN_API_VERSION,
        entry: "index.mjs"
      })
    );
    writeFileSync(join(okDir, "index.mjs"), "export function activate() {}\n");

    const okResult = validatePluginPackage(okDir);
    expect(okResult.valid).toBe(true);
    expect(okResult.issues).toEqual([]);

    const badDir = makeTempDir("ateam-plug-bad-");
    writeFileSync(
      join(badDir, "plugin.json"),
      JSON.stringify({
        id: "bad plugin!",
        version: "not-semver",
        apiVersion: 99
      })
    );
    writeFileSync(
      join(badDir, "index.mjs"),
      'const leaked = "sk-1234567890abcdefghijklmno";\n'
    );
    const badResult = validatePluginPackage(badDir);
    expect(badResult.valid).toBe(false);
    const codes = badResult.issues.map((i) => i.code);
    expect(codes).toContain("INVALID_ID");
    expect(codes).toContain("INVALID_SEMVER");
    expect(codes).toContain("UNSUPPORTED_API_VERSION");
    expect(codes).toContain("HYGIENE_SECRET_DETECTED");
  });

  it("hosts dual-surface Mini App webviews & JSON APIs through the built-in Web UI plugin", async () => {
    const registry = new PluginRegistry();
    await registry.activate(createWebUiPlugin({ host: "127.0.0.1", port: 0, token: "mini-tok" }));
    await registry.activate({
      manifest: {
        id: "@test/timeline-miniapp",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        const items: string[] = ["intro-card"];
        ctx.register({
          kind: "webview",
          id: "timeline",
          title: "Timeline Co-Editor",
          route: "timeline",
          renderHtml: () => "<html><body><h1>Timeline Co-Editor</h1></body></html>",
          handleApi: ({ method, subpath, body }) => {
            if (method === "POST" && subpath === "/items") {
              const title = String((body as { title?: string })?.title ?? "");
              items.push(title);
              return { status: 201, body: { items } };
            }
            return { status: 200, body: { items } };
          }
        });
      }
    });

    const store = createTuiStore({ cwd: "/work/repo" });
    const bridge: TuiWebBridge = {
      store,
      pluginRegistry: registry,
      submitGoal: () => true,
      navigate: () => undefined,
      setPanel: () => undefined,
      snapshot: () => ({
        activeTab: "chat",
        focusArea: "main",
        openPanels: { sessions: false, files: false, terminal: false },
        pluginPanels: []
      }),
      state: () => store.getSnapshot()
    };

    try {
      await registry.runHooks("tui/ready", bridge);
      const webCmd = registry.list("command").find((c) => c.name === "web");
      const url = String(await webCmd!.execute("")).replace("Web UI: ", "");
      const origin = new URL(url).origin;

      const listRes = await fetch(`${origin}/api/apps`, {
        headers: { Authorization: "Bearer mini-tok" }
      });
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toEqual({
        apps: [{ id: "timeline", title: "Timeline Co-Editor", url: "/apps/timeline" }]
      });

      const htmlRes = await fetch(`${origin}/apps/timeline?token=mini-tok`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("Timeline Co-Editor");

      const postRes = await fetch(`${origin}/api/apps/timeline/items`, {
        method: "POST",
        headers: {
          Authorization: "Bearer mini-tok",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ title: "chapter-2" })
      });
      expect(postRes.status).toBe(201);
      expect(await postRes.json()).toEqual({ items: ["intro-card", "chapter-2"] });
    } finally {
      await registry.dispose();
    }
  });
});

import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLUGIN_API_VERSION,
  PluginHost,
  compareSemver,
  isAutoUpdateDue,
  isNewerVersion,
  isValidSemver,
  parseSemver,
  readPluginState,
  satisfiesRange,
  type Plugin,
  type PluginFetchLike
} from "../../src/plugins/index.js";

const tempDirs: string[] = [];
const hosts: PluginHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writePluginDir(
  dir: string,
  manifest: Record<string, unknown>,
  code: string
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  await writeFile(join(dir, "index.mjs"), code, "utf8");
}

describe("SemVer engine", () => {
  it("parses, validates, and compares SemVer strings including prereleases", () => {
    expect(isValidSemver("1.2.3")).toBe(true);
    expect(isValidSemver("v1.2.3-alpha.1+build.42")).toBe(true);
    expect(isValidSemver("1.2")).toBe(false);
    expect(isValidSemver("not-a-version")).toBe(false);

    expect(parseSemver("1.2.3-beta.2+meta")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["beta", 2],
      build: ["meta"],
      raw: "1.2.3-beta.2+meta"
    });

    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2")).toBeLessThan(0);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(isNewerVersion("1.1.0", "1.0.9")).toBe(true);
    expect(isNewerVersion("1.0.0", "1.0.0")).toBe(false);
    expect(isNewerVersion("1.0.0-beta.1", "1.0.0")).toBe(false);
  });

  it("evaluates caret, tilde, wildcard, comparator, and OR ranges", () => {
    expect(satisfiesRange("0.6.3", "^0.6.0")).toBe(true);
    expect(satisfiesRange("0.7.0", "^0.6.0")).toBe(false);
    expect(satisfiesRange("1.5.0", "^1.2.3")).toBe(true);
    expect(satisfiesRange("2.0.0", "^1.2.3")).toBe(false);
    expect(satisfiesRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesRange("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfiesRange("0.6.4", ">=0.6.0 <0.7.0")).toBe(true);
    expect(satisfiesRange("0.7.0", ">=0.6.0 <0.7.0")).toBe(false);
    expect(satisfiesRange("2.1.0", "^1.0.0 || ^2.0.0")).toBe(true);
    expect(satisfiesRange("1.4.2", "1.x")).toBe(true);
    expect(satisfiesRange("3.0.0", "*")).toBe(true);
    expect(satisfiesRange("1.2.3", "invalid-range")).toBe(false);
  });
});

describe("PluginHost version compatibility and dependency resolution", () => {
  it("enforces ateamVersion ranges without breaking compatible plugins", async () => {
    const root = await makeTempDir("ateam-plugin-compat-");
    await writePluginDir(
      join(root, "good"),
      {
        id: "@local/good",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        ateamVersion: "^0.6.0"
      },
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "good", name: "good", description: "good", execute: () => "ok" });
      }`
    );
    await writePluginDir(
      join(root, "future"),
      {
        id: "@local/future",
        version: "2.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        ateamVersion: ">=1.0.0"
      },
      `export function activate() {}`
    );

    const host = new PluginHost({ root, hostVersion: "0.6.2" });
    hosts.push(host);
    const snapshot = await host.load();

    expect(snapshot.plugins.find((p) => p.id === "@local/good")?.loaded).toBe(true);
    const future = snapshot.plugins.find((p) => p.id === "@local/future");
    expect(future?.loaded).toBe(false);
    expect(future?.error).toContain("requires ATeam >=1.0.0");
  });

  it("loads dependencies in topological order and rejects missing, incompatible, or cyclic dependencies", async () => {
    const root = await makeTempDir("ateam-plugin-deps-");
    const loadOrder: string[] = [];
    const builtinCore: Plugin = {
      manifest: {
        id: "@ateam/core-helper",
        version: "1.2.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate() {
        loadOrder.push("@ateam/core-helper");
      }
    };

    // Alphabetically earlier plugin depends on alphabetically later @local/z-base and built-in.
    await writePluginDir(
      join(root, "a-consumer"),
      {
        id: "@local/a-consumer",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        dependencies: {
          "@local/z-base": "^1.0.0",
          "@ateam/core-helper": "^1.0.0"
        }
      },
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "consumer", name: "consumer", description: "consumer", execute: () => "consumer" });
      }`
    );
    await writePluginDir(
      join(root, "z-base"),
      {
        id: "@local/z-base",
        version: "1.1.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs"
      },
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "base", name: "base", description: "base", execute: () => "base" });
      }`
    );
    await writePluginDir(
      join(root, "bad-range"),
      {
        id: "@local/bad-range",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        dependencies: { "@local/z-base": "^2.0.0" }
      },
      `export function activate() {}`
    );
    await writePluginDir(
      join(root, "missing-dep"),
      {
        id: "@local/missing-dep",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        dependencies: { "@local/nonexistent": "^1.0.0" }
      },
      `export function activate() {}`
    );
    await writePluginDir(
      join(root, "cycle-a"),
      {
        id: "@local/cycle-a",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        dependencies: { "@local/cycle-b": "^1.0.0" }
      },
      `export function activate() {}`
    );
    await writePluginDir(
      join(root, "cycle-b"),
      {
        id: "@local/cycle-b",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        dependencies: { "@local/cycle-a": "^1.0.0" }
      },
      `export function activate() {}`
    );

    const host = new PluginHost({ root, builtins: [builtinCore] });
    hosts.push(host);
    const snapshot = await host.load();

    // Verify z-base command registered before a-consumer command.
    const commandIds = host.registry.list("command").map((c) => c.id);
    expect(commandIds).toEqual(["base", "consumer"]);

    expect(snapshot.plugins.find((p) => p.id === "@local/a-consumer")?.loaded).toBe(true);
    expect(snapshot.plugins.find((p) => p.id === "@local/z-base")?.loaded).toBe(true);
    expect(snapshot.plugins.find((p) => p.id === "@local/bad-range")?.error).toContain(
      'does not satisfy required range "^2.0.0"'
    );
    expect(snapshot.plugins.find((p) => p.id === "@local/missing-dep")?.error).toContain(
      'Missing required dependency "@local/nonexistent"'
    );
    expect(snapshot.plugins.find((p) => p.id === "@local/cycle-a")?.error).toContain(
      "Circular plugin dependency"
    );
    expect(snapshot.plugins.find((p) => p.id === "@local/cycle-b")?.error).toContain(
      "Circular plugin dependency"
    );
  });
});

describe("Transactional plugin updater, pinning, rollback, and auto-update", () => {
  it("checks, updates, backs up, rolls back, and honors version pins for local sources", async () => {
    const root = await makeTempDir("ateam-plugin-root-");
    const upstream = await makeTempDir("ateam-plugin-upstream-");

    await writePluginDir(
      join(root, "greeter"),
      {
        id: "@local/greeter",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "local", path: upstream }
      },
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "greet", name: "greet", description: "v1", execute: () => "hello v1" });
      }`
    );
    await writePluginDir(
      upstream,
      {
        id: "@local/greeter",
        version: "1.2.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "local", path: upstream }
      },
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "greet", name: "greet", description: "v1.2", execute: () => "hello v1.2" });
      }`
    );

    const host = new PluginHost({ root });
    hosts.push(host);
    await host.load();
    expect(await host.registry.get("command", "greet")?.execute("")).toBe("hello v1");

    // Check updates
    const checks = await host.checkUpdates();
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      id: "@local/greeter",
      currentVersion: "1.0.0",
      availableVersion: "1.2.0",
      updateAvailable: true,
      compatible: true,
      blockedByPin: false
    });
    expect(host.snapshot?.plugins[0]?.availableVersion).toBe("1.2.0");

    // Pin blocks normal update
    await host.pinPlugin("@local/greeter");
    expect(host.snapshot?.plugins[0]?.pinnedVersion).toBe("1.0.0");
    await expect(host.updatePlugin("@local/greeter")).rejects.toThrow("pinned at 1.0.0");

    // Unpin and update
    await host.unpinPlugin("@local/greeter");
    const updated = await host.updatePlugin("@local/greeter");
    expect(updated).toMatchObject({
      id: "@local/greeter",
      previousVersion: "1.0.0",
      version: "1.2.0",
      updated: true
    });
    expect(updated.integrity).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(await host.registry.get("command", "greet")?.execute("")).toBe("hello v1.2");
    expect(host.snapshot?.plugins[0]?.rollbackAvailable).toBe(true);

    // Rollback restores 1.0.0 cleanly
    const rolled = await host.rollbackPlugin("@local/greeter");
    expect(rolled).toMatchObject({
      id: "@local/greeter",
      fromVersion: "1.2.0",
      toVersion: "1.0.0"
    });
    expect(await host.registry.get("command", "greet")?.execute("")).toBe("hello v1");

    // Verify .staging is empty/cleaned
    const stagingEntries = await readdir(join(root, ".staging")).catch(() => []);
    expect(stagingEntries).toHaveLength(0);
  });

  it("verifies SHA-256 and smoke-imports manifest releases without clobbering on failure", async () => {
    const root = await makeTempDir("ateam-plugin-manifest-");
    const goodCode = `export function activate(ctx) {
      ctx.register({ kind: "command", id: "remote", name: "remote", description: "v2", execute: () => "remote v2" });
    }`;
    const goodHash = createHash("sha256").update(goodCode, "utf8").digest("hex");

    const responses = new Map<string, string>([
      [
        "https://plugins.example/bad-hash/release.json",
        JSON.stringify({
          version: "2.0.0",
          apiVersion: PLUGIN_API_VERSION,
          entrypointUrl: "https://plugins.example/bad-hash/index.mjs",
          sha256: "0".repeat(64)
        })
      ],
      ["https://plugins.example/bad-hash/index.mjs", goodCode],
      [
        "https://plugins.example/bad-code/release.json",
        JSON.stringify({
          version: "2.0.0",
          apiVersion: PLUGIN_API_VERSION,
          entrypointUrl: "https://plugins.example/bad-code/index.mjs"
        })
      ],
      ["https://plugins.example/bad-code/index.mjs", "export const notActivate = 123;"],
      [
        "https://plugins.example/good/release.json",
        JSON.stringify({
          version: "2.0.0",
          apiVersion: PLUGIN_API_VERSION,
          ateamVersion: "^0.6.0",
          files: [
            {
              path: "index.mjs",
              url: "./index.mjs",
              sha256: `sha256-${goodHash}`
            }
          ]
        })
      ],
      ["https://plugins.example/good/index.mjs", goodCode]
    ]);

    const fakeFetch: PluginFetchLike = async (url) => {
      const body = responses.get(url);
      if (body === undefined) {
        return {
          ok: false,
          status: 404,
          statusText: "Not Found",
          text: async () => "Not Found",
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
      const buf = Buffer.from(body, "utf8");
      return {
        ok: true,
        status: 200,
        text: async () => body,
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      };
    };

    const pluginDir = join(root, "remote");
    const v1Code = `export function activate(ctx) {
      ctx.register({ kind: "command", id: "remote", name: "remote", description: "v1", execute: () => "remote v1" });
    }`;

    // 1. Bad SHA-256 fails without modifying installed plugin
    await writePluginDir(
      pluginDir,
      {
        id: "@remote/demo",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "manifest", url: "https://plugins.example/bad-hash/release.json" }
      },
      v1Code
    );
    const host = new PluginHost({ root, updateOptions: { fetch: fakeFetch } });
    hosts.push(host);
    await host.load();

    await expect(host.updatePlugin("@remote/demo")).rejects.toThrow("SHA-256 verification failed");
    expect(JSON.parse(await readFile(join(pluginDir, "plugin.json"), "utf8")).version).toBe("1.0.0");

    // 2. Broken entrypoint (missing activate) fails smoke-import without modifying installed plugin
    await writePluginDir(
      pluginDir,
      {
        id: "@remote/demo",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "manifest", url: "https://plugins.example/bad-code/release.json" }
      },
      v1Code
    );
    await expect(host.updatePlugin("@remote/demo")).rejects.toThrow(
      "must export an activate function"
    );
    expect(JSON.parse(await readFile(join(pluginDir, "plugin.json"), "utf8")).version).toBe("1.0.0");

    // 3. Valid SHA-256 + valid module updates and reloads cleanly
    await writePluginDir(
      pluginDir,
      {
        id: "@remote/demo",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "manifest", url: "https://plugins.example/good/release.json" }
      },
      v1Code
    );
    const updated = await host.updatePlugin("@remote/demo");
    expect(updated.updated).toBe(true);
    expect(updated.version).toBe("2.0.0");
    expect(await host.registry.get("command", "remote")?.execute("")).toBe("remote v2");
  });

  it("supports file:// manifest updates and auto-update notify/auto-apply cycles", async () => {
    const root = await makeTempDir("ateam-plugin-auto-");
    const feedDir = await makeTempDir("ateam-plugin-feed-");
    const entryPath = join(feedDir, "index.mjs");
    const releasePath = join(feedDir, "release.json");

    await writeFile(
      entryPath,
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "auto", name: "auto", description: "v1.1", execute: () => "auto v1.1" });
      }`,
      "utf8"
    );
    await writeFile(
      releasePath,
      JSON.stringify({
        version: "1.1.0",
        apiVersion: PLUGIN_API_VERSION,
        entrypointUrl: pathToFileURL(entryPath).href
      }),
      "utf8"
    );
    await writePluginDir(
      join(root, "auto"),
      {
        id: "@local/auto",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "manifest", url: pathToFileURL(releasePath).href }
      },
      `export function activate(ctx) {
        ctx.register({ kind: "command", id: "auto", name: "auto", description: "v1", execute: () => "auto v1" });
      }`
    );

    const host = new PluginHost({ root });
    hosts.push(host);
    await host.load();

    expect(
      isAutoUpdateDue(
        { enabled: true, intervalMinutes: 30, autoApply: false },
        new Date("2026-12-15T10:00:00Z")
      )
    ).toBe(true);
    expect(
      isAutoUpdateDue(
        {
          enabled: true,
          intervalMinutes: 30,
          autoApply: false,
          lastCheckedAt: "2026-12-15T09:50:00Z"
        },
        new Date("2026-12-15T10:00:00Z")
      )
    ).toBe(false);

    // Notify-only mode checks without applying
    await host.setAutoUpdate({ enabled: true, intervalMinutes: 15, autoApply: false });
    const notifyRun = await host.runAutoUpdateCycle();
    expect(notifyRun.checked[0]?.availableVersion).toBe("1.1.0");
    expect(notifyRun.updated).toHaveLength(0);
    expect(await host.registry.get("command", "auto")?.execute("")).toBe("auto v1");

    // Auto-apply mode applies and reloads
    await host.setAutoUpdate({ enabled: true, intervalMinutes: 15, autoApply: true });
    const applyRun = await host.runAutoUpdateCycle();
    expect(applyRun.updated).toHaveLength(1);
    expect(applyRun.updated[0]?.version).toBe("1.1.0");
    expect(await host.registry.get("command", "auto")?.execute("")).toBe("auto v1.1");

    const state = await readPluginState(root);
    expect(state.autoUpdate?.enabled).toBe(true);
    expect(state.autoUpdate?.autoApply).toBe(true);
    expect(state.records?.["@local/auto"]?.currentVersion).toBe("1.1.0");
  });
});

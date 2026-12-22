import { describe, expect, it } from "vitest";
import type {
  Harness,
  HarnessDescriptor,
  HarnessPromptOptions,
  HarnessPromptResult
} from "../../src/adapters/types.js";
import type { HarnessProvider } from "../../src/orchestrator/agents.js";
import {
  HarnessPool,
  PooledHarnessProvider
} from "../../src/orchestrator/harness-pool.js";

function makeDescriptor(id = "codex"): HarnessDescriptor {
  return {
    id,
    name: `Fake ${id}`,
    command: "fake-cmd",
    args: [],
    roles: ["planner", "worker", "coder", "researcher", "reviewer"],
    protocol: "acp-v1"
  };
}

interface MockHarness extends Harness {
  readonly instanceId: number;
  readonly cwd: string;
  readonly initializeCalls: number;
  readonly promptCalls: number;
  readonly cancelCalls: number;
  readonly closeCalls: number;
  readonly closed: boolean;
}

interface MockProviderController {
  provider: HarnessProvider;
  created: MockHarness[];
  setNextBehavior(behavior: {
    initializeError?: Error;
    promptError?: Error;
    stopReason?: string;
    onPrompt?: (options: HarnessPromptOptions) => Promise<HarnessPromptResult> | HarnessPromptResult;
  }): void;
}

function createMockProvider(): MockProviderController {
  const created: MockHarness[] = [];
  let nextId = 1;
  let nextBehavior: {
    initializeError?: Error;
    promptError?: Error;
    stopReason?: string;
    onPrompt?: (options: HarnessPromptOptions) => Promise<HarnessPromptResult> | HarnessPromptResult;
  } = {};

  const provider: HarnessProvider = {
    create(descriptor, cwd) {
      const instanceId = nextId++;
      const behavior = nextBehavior;
      nextBehavior = {};

      let initializeCalls = 0;
      let promptCalls = 0;
      let cancelCalls = 0;
      let closeCalls = 0;
      let closed = false;

      const harness: MockHarness = {
        descriptor,
        instanceId,
        cwd,
        get initializeCalls() {
          return initializeCalls;
        },
        get promptCalls() {
          return promptCalls;
        },
        get cancelCalls() {
          return cancelCalls;
        },
        get closeCalls() {
          return closeCalls;
        },
        get closed() {
          return closed;
        },
        async initialize() {
          initializeCalls += 1;
          if (behavior.initializeError) {
            throw behavior.initializeError;
          }
        },
        async prompt(options) {
          promptCalls += 1;
          if (behavior.onPrompt) {
            return await behavior.onPrompt(options);
          }
          if (behavior.promptError) {
            throw behavior.promptError;
          }
          return {
            text: `reply#${instanceId}:${options.prompt}`,
            sessionId: `sess-${instanceId}`,
            stopReason: behavior.stopReason ?? "end_turn"
          };
        },
        async cancel() {
          cancelCalls += 1;
        },
        async close() {
          closeCalls += 1;
          closed = true;
        }
      };

      created.push(harness);
      return harness;
    }
  };

  return {
    provider,
    created,
    setNextBehavior(behavior) {
      nextBehavior = behavior;
    }
  };
}

describe("HarnessPool & PooledHarnessProvider", () => {
  it("reuses an initialized harness for sequential calls with the same (harnessId, cwd)", async () => {
    const mock = createMockProvider();
    const pooled = new PooledHarnessProvider(mock.provider);
    const descriptor = makeDescriptor("codex");

    try {
      const first = pooled.create(descriptor, "/tmp/ateam-pool-repo");
      await first.initialize();
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 1,
        evictions: 0,
        active: 1,
        idle: 0
      });

      const res1 = await first.prompt({ cwd: "/tmp/ateam-pool-repo", prompt: "turn 1" });
      expect(res1.text).toBe("reply#1:turn 1");
      await first.close();

      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 1,
        evictions: 0,
        active: 0,
        idle: 1
      });
      expect(mock.created).toHaveLength(1);
      expect(mock.created[0]?.closed).toBe(false);

      // Equivalent path (/tmp/ateam-pool-repo/.) resolves to the same key and reuses instance #1.
      const second = pooled.create(descriptor, "/tmp/ateam-pool-repo/.");
      await second.initialize();
      // Calling initialize() again on the same proxy is idempotent.
      await second.initialize();
      const res2 = await second.prompt({ cwd: "/tmp/ateam-pool-repo", prompt: "turn 2" });
      expect(res2.text).toBe("reply#1:turn 2");
      await second.close();

      expect(mock.created).toHaveLength(1);
      expect(mock.created[0]?.initializeCalls).toBe(1);
      expect(mock.created[0]?.promptCalls).toBe(2);
      expect(mock.created[0]?.closeCalls).toBe(0);
      expect(pooled.getStats()).toEqual({
        hits: 1,
        misses: 1,
        evictions: 0,
        active: 0,
        idle: 1
      });
    } finally {
      await pooled.dispose();
    }
  });

  it("isolates harnesses across different cwds and different harnessIds", async () => {
    const mock = createMockProvider();
    const pooled = new PooledHarnessProvider(mock.provider);
    const codex = makeDescriptor("codex");
    const claude = makeDescriptor("claude");

    try {
      // (codex, /repo-a)
      const h1 = pooled.create(codex, "/tmp/repo-a");
      await h1.initialize();
      await h1.prompt({ cwd: "/tmp/repo-a", prompt: "p1" });
      await h1.close();

      // (codex, /repo-b) -> different cwd -> miss
      const h2 = pooled.create(codex, "/tmp/repo-b");
      await h2.initialize();
      await h2.prompt({ cwd: "/tmp/repo-b", prompt: "p2" });
      await h2.close();

      // (claude, /repo-a) -> different harnessId -> miss
      const h3 = pooled.create(claude, "/tmp/repo-a");
      await h3.initialize();
      await h3.prompt({ cwd: "/tmp/repo-a", prompt: "p3" });
      await h3.close();

      expect(mock.created).toHaveLength(3);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 3,
        evictions: 0,
        active: 0,
        idle: 3
      });

      // Re-acquiring (codex, /repo-a) hits instance #1 specifically.
      const h4 = pooled.create(codex, "/tmp/repo-a");
      await h4.initialize();
      const res4 = await h4.prompt({ cwd: "/tmp/repo-a", prompt: "p4" });
      expect(res4.text).toBe("reply#1:p4");
      await h4.close();

      expect(pooled.getStats().hits).toBe(1);
      expect(pooled.getStats().misses).toBe(3);
    } finally {
      await pooled.dispose();
    }
  });

  it("evicts and closes tainted harnesses when prompt throws, cancels, or aborts", async () => {
    const mock = createMockProvider();
    const pooled = new PooledHarnessProvider(mock.provider);
    const descriptor = makeDescriptor("codex");

    try {
      // Case 1: prompt() throws
      mock.setNextBehavior({ promptError: new Error("agent crashed") });
      const throwing = pooled.create(descriptor, "/tmp/taint");
      await throwing.initialize();
      await expect(
        throwing.prompt({ cwd: "/tmp/taint", prompt: "boom" })
      ).rejects.toThrow("agent crashed");
      await throwing.close();

      expect(mock.created[0]?.closed).toBe(true);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 1,
        evictions: 1,
        active: 0,
        idle: 0
      });

      // Case 2: prompt() returns stopReason === "cancelled"
      mock.setNextBehavior({ stopReason: "cancelled" });
      const cancelled = pooled.create(descriptor, "/tmp/taint");
      await cancelled.initialize();
      const cancelledRes = await cancelled.prompt({
        cwd: "/tmp/taint",
        prompt: "cancel me"
      });
      expect(cancelledRes.stopReason).toBe("cancelled");
      await cancelled.close();

      expect(mock.created[1]?.closed).toBe(true);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 2,
        evictions: 2,
        active: 0,
        idle: 0
      });

      // Case 3: signal aborts during prompt even if underlying returns end_turn
      const controller = new AbortController();
      mock.setNextBehavior({
        onPrompt: async () => {
          controller.abort(new Error("user aborted"));
          return { text: "partial", sessionId: "s3", stopReason: "end_turn" };
        }
      });
      const aborted = pooled.create(descriptor, "/tmp/taint");
      await aborted.initialize();
      await aborted.prompt({
        cwd: "/tmp/taint",
        prompt: "abort me",
        signal: controller.signal
      });
      await aborted.close();

      expect(mock.created[2]?.closed).toBe(true);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 3,
        evictions: 3,
        active: 0,
        idle: 0
      });

      // Next caller receives a brand-new, clean harness (#4).
      const clean = pooled.create(descriptor, "/tmp/taint");
      await clean.initialize();
      const cleanRes = await clean.prompt({ cwd: "/tmp/taint", prompt: "fresh" });
      expect(cleanRes.text).toBe("reply#4:fresh");
      await clean.close();

      expect(mock.created).toHaveLength(4);
      expect(mock.created[3]?.closed).toBe(false);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 4,
        evictions: 3,
        active: 0,
        idle: 1
      });
    } finally {
      await pooled.dispose();
    }
  });

  it("enforces maxPerKey and maxTotal with LRU eviction", async () => {
    const mock = createMockProvider();
    let now = 1_000;
    const pooled = new PooledHarnessProvider(mock.provider, {
      maxPerKey: 1,
      maxTotal: 2,
      idleTimeoutMs: 60_000,
      now: () => now
    });
    const descriptor = makeDescriptor("codex");

    try {
      // Two concurrent calls for the same key exceed maxPerKey=1 when both close.
      const a1 = pooled.create(descriptor, "/tmp/k1");
      const a2 = pooled.create(descriptor, "/tmp/k1");
      await a1.initialize();
      await a2.initialize();
      expect(pooled.getStats().active).toBe(2);

      now = 1_100;
      await a1.close();
      expect(pooled.getStats().idle).toBe(1);
      expect(mock.created[0]?.closed).toBe(false);

      now = 1_200;
      await a2.close();
      // Oldest in bucket (#1) evicted so only 1 idle remains for /tmp/k1.
      expect(mock.created[0]?.closed).toBe(true);
      expect(mock.created[1]?.closed).toBe(false);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 2,
        evictions: 1,
        active: 0,
        idle: 1
      });

      // Fill second global slot (/tmp/k2).
      const b1 = pooled.create(descriptor, "/tmp/k2");
      await b1.initialize();
      now = 1_300;
      await b1.close();
      expect(pooled.getStats().idle).toBe(2);

      // Third distinct key (/tmp/k3) evicts globally oldest idle (/tmp/k1 -> instance #2).
      const c1 = pooled.create(descriptor, "/tmp/k3");
      await c1.initialize();
      now = 1_400;
      await c1.close();

      expect(mock.created[1]?.closed).toBe(true);
      expect(mock.created[2]?.closed).toBe(false);
      expect(mock.created[3]?.closed).toBe(false);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 4,
        evictions: 2,
        active: 0,
        idle: 2
      });
    } finally {
      await pooled.dispose();
    }
  });

  it("evicts idle harnesses after idleTimeoutMs via both timer and clock checks", async () => {
    // 1. Timer-driven eviction
    const mockTimer = createMockProvider();
    const timedPool = new PooledHarnessProvider(mockTimer.provider, {
      idleTimeoutMs: 25
    });
    const descriptor = makeDescriptor("codex");

    try {
      const h = timedPool.create(descriptor, "/tmp/idle-timer");
      await h.initialize();
      await h.close();
      expect(timedPool.getStats().idle).toBe(1);
      expect(mockTimer.created[0]?.closed).toBe(false);

      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 70);
      });

      expect(mockTimer.created[0]?.closed).toBe(true);
      expect(timedPool.getStats()).toEqual({
        hits: 0,
        misses: 1,
        evictions: 1,
        active: 0,
        idle: 0
      });
    } finally {
      await timedPool.dispose();
    }

    // 2. Deterministic clock-driven expiry on acquire()
    const mockClock = createMockProvider();
    let fakeNow = 10_000;
    const clockPool = new HarnessPool(mockClock.provider, {
      idleTimeoutMs: 5_000,
      now: () => fakeNow
    });

    try {
      const lease1 = await clockPool.acquire(descriptor, "/tmp/idle-clock");
      await lease1.release();
      expect(clockPool.getStats().idle).toBe(1);

      // Advance clock past idleTimeoutMs before timer fires.
      fakeNow += 6_000;
      const lease2 = await clockPool.acquire(descriptor, "/tmp/idle-clock");
      expect(lease2.hit).toBe(false);
      expect(mockClock.created[0]?.closed).toBe(true);
      expect(mockClock.created).toHaveLength(2);
      expect(clockPool.getStats()).toEqual({
        hits: 0,
        misses: 2,
        evictions: 1,
        active: 1,
        idle: 0
      });
      await lease2.release();
    } finally {
      await clockPool.dispose();
    }
  });

  it("dispose() closes every idle and active harness cleanly and blocks further acquisitions", async () => {
    const mock = createMockProvider();
    const pooled = new PooledHarnessProvider(mock.provider);
    const descriptor = makeDescriptor("codex");

    const idleProxy = pooled.create(descriptor, "/tmp/dispose-idle");
    await idleProxy.initialize();
    await idleProxy.close();

    const activeProxy = pooled.create(descriptor, "/tmp/dispose-active");
    await activeProxy.initialize();

    expect(pooled.getStats()).toEqual({
      hits: 0,
      misses: 2,
      evictions: 0,
      active: 1,
      idle: 1
    });

    await pooled.dispose();

    expect(mock.created[0]?.closed).toBe(true);
    expect(mock.created[1]?.closed).toBe(true);
    expect(pooled.getStats()).toEqual({
      hits: 0,
      misses: 2,
      evictions: 0,
      active: 0,
      idle: 0
    });

    // Closing an already-disposed active proxy is safe and does not double-close.
    await activeProxy.close();
    expect(mock.created[1]?.closeCalls).toBe(1);

    // Subsequent initialize rejects because pool is disposed.
    const afterDispose = pooled.create(descriptor, "/tmp/dispose-after");
    await expect(afterDispose.initialize()).rejects.toThrow("disposed");
  });

  it("cleans up when underlying initialize() throws without leaking active count", async () => {
    const mock = createMockProvider();
    const pooled = new PooledHarnessProvider(mock.provider);
    const descriptor = makeDescriptor("codex");

    try {
      mock.setNextBehavior({ initializeError: new Error("spawn ENOENT") });
      const proxy = pooled.create(descriptor, "/tmp/init-fail");
      await expect(proxy.initialize()).rejects.toThrow("spawn ENOENT");
      await proxy.close();

      expect(mock.created[0]?.closed).toBe(true);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 1,
        evictions: 0,
        active: 0,
        idle: 0
      });
    } finally {
      await pooled.dispose();
    }
  });

  it("taints lease when cancel() is invoked explicitly", async () => {
    const mock = createMockProvider();
    const pooled = new PooledHarnessProvider(mock.provider);
    const descriptor = makeDescriptor("codex");

    try {
      const proxy = pooled.create(descriptor, "/tmp/cancel-explicit");
      await proxy.initialize();
      await proxy.cancel("sess-1");
      await proxy.close();

      expect(mock.created[0]?.cancelCalls).toBe(1);
      expect(mock.created[0]?.closed).toBe(true);
      expect(pooled.getStats()).toEqual({
        hits: 0,
        misses: 1,
        evictions: 1,
        active: 0,
        idle: 0
      });
    } finally {
      await pooled.dispose();
    }
  });
});

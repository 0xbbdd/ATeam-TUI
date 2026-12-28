import { resolve } from "node:path";
import type {
  Harness,
  HarnessDescriptor,
  HarnessPromptOptions,
  HarnessPromptResult
} from "../adapters/types.js";
import type { HarnessProvider } from "./agents.js";

const DEFAULT_MAX_PER_KEY = 2;
const DEFAULT_MAX_TOTAL = 8;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

export interface HarnessPoolOptions {
  /** Maximum number of idle harnesses cached per (descriptor.id, resolvedCwd) key. Default: 2. */
  maxPerKey?: number;
  /** Maximum total number of idle harnesses cached across all keys. Default: 8. */
  maxTotal?: number;
  /** Idle duration in milliseconds before an unused harness is evicted and closed. Default: 60_000. */
  idleTimeoutMs?: number;
  /** Clock provider for idle expiration checks. Default: Date.now. */
  now?: () => number;
}

export interface HarnessPoolStats {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly active: number;
  readonly idle: number;
}

export interface HarnessLease {
  readonly harness: Harness;
  readonly key: string;
  readonly hit: boolean;
  readonly tainted: boolean;
  markTainted(): void;
  release(): Promise<void>;
}

interface IdleEntry {
  readonly key: string;
  readonly harness: Harness;
  readonly idleSince: number;
  readonly seq: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

interface ActiveEntry {
  readonly key: string;
  readonly harness: Harness;
  tainted: boolean;
  released: boolean;
}

/**
 * Lease-based reusable ACP harness pool keyed by `(descriptor.id, resolvedCwd)`.
 *
 * Keeps already-initialized harness processes warm across sequential turns in the
 * same working directory, evicts tainted or idle processes cleanly, and tracks
 * all in-flight and idle handles so `dispose()` leaves zero leaked processes.
 */
export class HarnessPool {
  readonly #inner: HarnessProvider;
  readonly #maxPerKey: number;
  readonly #maxTotal: number;
  readonly #idleTimeoutMs: number;
  readonly #now: () => number;

  readonly #idleByKey = new Map<string, IdleEntry[]>();
  readonly #active = new Set<ActiveEntry>();
  readonly #initializing = new Set<Harness>();
  readonly #pendingCloses = new Set<Promise<void>>();

  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #idleCount = 0;
  #seq = 0;
  #disposed = false;

  constructor(inner: HarnessProvider, options: HarnessPoolOptions = {}) {
    this.#inner = inner;
    this.#maxPerKey = Math.max(0, Math.floor(options.maxPerKey ?? DEFAULT_MAX_PER_KEY));
    this.#maxTotal = Math.max(0, Math.floor(options.maxTotal ?? DEFAULT_MAX_TOTAL));
    this.#idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.#now = options.now ?? (() => Date.now());
  }

  static keyFor(descriptor: Pick<HarnessDescriptor, "id">, cwd: string): string {
    return `${descriptor.id}\0${resolve(cwd)}`;
  }

  getStats(): HarnessPoolStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      active: this.#active.size,
      idle: this.#idleCount
    };
  }

  /**
   * Acquires a lease for an already-initialized harness matching `(descriptor.id, resolvedCwd)`.
   * Reuses a warm idle harness when available (hit), otherwise creates and initializes one (miss).
   */
  async acquire(descriptor: HarnessDescriptor, cwd: string): Promise<HarnessLease> {
    if (this.#disposed) {
      throw new Error("HarnessPool has been disposed");
    }

    const resolvedCwd = resolve(cwd);
    const key = HarnessPool.keyFor(descriptor, resolvedCwd);

    const idleEntry = await this.#popHealthyIdle(key);
    if (idleEntry) {
      if (this.#disposed) {
        await this.#closeTracked(idleEntry.harness);
        throw new Error("HarnessPool has been disposed");
      }
      this.#hits += 1;
      const activeEntry: ActiveEntry = {
        key,
        harness: idleEntry.harness,
        tainted: false,
        released: false
      };
      this.#active.add(activeEntry);
      return this.#createLease(activeEntry, true);
    }

    this.#misses += 1;
    const harness = this.#inner.create(descriptor, resolvedCwd);
    this.#initializing.add(harness);
    try {
      await harness.initialize();
    } catch (error) {
      this.#initializing.delete(harness);
      await this.#closeTracked(harness);
      throw error;
    }
    this.#initializing.delete(harness);

    if (this.#disposed) {
      await this.#closeTracked(harness);
      throw new Error("HarnessPool has been disposed");
    }

    const activeEntry: ActiveEntry = {
      key,
      harness,
      tainted: false,
      released: false
    };
    this.#active.add(activeEntry);
    return this.#createLease(activeEntry, false);
  }

  /**
   * Evicts and closes any idle harnesses whose idle duration has reached `idleTimeoutMs`.
   */
  async evictExpired(): Promise<number> {
    const expired = this.#detachExpiredEntries();
    if (expired.length === 0) return 0;
    await Promise.all(expired.map((entry) => this.#closeTracked(entry.harness)));
    return expired.length;
  }

  /**
   * Closes every idle, active, and initializing harness cleanly and marks the pool disposed.
   */
  async dispose(): Promise<void> {
    this.#disposed = true;
    const toClose: Harness[] = [];

    for (const bucket of this.#idleByKey.values()) {
      for (const entry of bucket) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        toClose.push(entry.harness);
      }
    }
    this.#idleByKey.clear();
    this.#idleCount = 0;

    for (const entry of this.#active) {
      entry.released = true;
      toClose.push(entry.harness);
    }
    this.#active.clear();

    for (const harness of this.#initializing) {
      toClose.push(harness);
    }
    this.#initializing.clear();

    await Promise.all([
      ...toClose.map((harness) => this.#closeTracked(harness)),
      ...this.#pendingCloses
    ]);
  }

  async closeAll(): Promise<void> {
    await this.dispose();
  }

  #createLease(activeEntry: ActiveEntry, hit: boolean): HarnessLease {
    return {
      harness: activeEntry.harness,
      key: activeEntry.key,
      hit,
      get tainted() {
        return activeEntry.tainted;
      },
      markTainted: () => {
        activeEntry.tainted = true;
      },
      release: () => this.#release(activeEntry)
    };
  }

  async #popHealthyIdle(key: string): Promise<IdleEntry | undefined> {
    const bucket = this.#idleByKey.get(key);
    if (!bucket || bucket.length === 0) return undefined;

    const expired: Harness[] = [];
    let selected: IdleEntry | undefined;

    while (bucket.length > 0) {
      const candidate = bucket.pop()!;
      if (candidate.timer !== undefined) {
        clearTimeout(candidate.timer);
        candidate.timer = undefined;
      }
      this.#idleCount -= 1;

      if (this.#isExpired(candidate)) {
        this.#evictions += 1;
        expired.push(candidate.harness);
        continue;
      }
      selected = candidate;
      break;
    }

    if (bucket.length === 0) {
      this.#idleByKey.delete(key);
    }

    if (expired.length > 0) {
      await Promise.all(expired.map((harness) => this.#closeTracked(harness)));
    }
    return selected;
  }

  async #release(activeEntry: ActiveEntry): Promise<void> {
    if (activeEntry.released) return;
    activeEntry.released = true;

    const wasActive = this.#active.delete(activeEntry);
    if (!wasActive) return;

    if (this.#disposed) {
      await this.#closeTracked(activeEntry.harness);
      return;
    }

    if (activeEntry.tainted) {
      this.#evictions += 1;
      await this.#closeTracked(activeEntry.harness);
      return;
    }

    if (this.#maxPerKey <= 0 || this.#maxTotal <= 0 || this.#idleTimeoutMs <= 0) {
      this.#evictions += 1;
      await this.#closeTracked(activeEntry.harness);
      return;
    }

    const toClose: Harness[] = this.#detachExpiredEntries().map((entry) => entry.harness);

    let bucket = this.#idleByKey.get(activeEntry.key);
    if (!bucket) {
      bucket = [];
      this.#idleByKey.set(activeEntry.key, bucket);
    }

    while (bucket.length >= this.#maxPerKey) {
      const oldestInBucket = bucket.shift()!;
      if (oldestInBucket.timer !== undefined) {
        clearTimeout(oldestInBucket.timer);
        oldestInBucket.timer = undefined;
      }
      this.#idleCount -= 1;
      this.#evictions += 1;
      toClose.push(oldestInBucket.harness);
    }

    while (this.#idleCount >= this.#maxTotal) {
      const oldestGlobal = this.#detachOldestIdleEntry();
      if (!oldestGlobal) break;
      this.#evictions += 1;
      toClose.push(oldestGlobal.harness);
    }

    const idleEntry: IdleEntry = {
      key: activeEntry.key,
      harness: activeEntry.harness,
      idleSince: this.#now(),
      seq: ++this.#seq
    };
    const timer = setTimeout(() => {
      void this.#evictIdleEntry(idleEntry);
    }, this.#idleTimeoutMs);
    timer.unref?.();
    idleEntry.timer = timer;

    // Bucket might have been deleted if global eviction emptied it.
    let targetBucket = this.#idleByKey.get(activeEntry.key);
    if (!targetBucket) {
      targetBucket = [];
      this.#idleByKey.set(activeEntry.key, targetBucket);
    }
    targetBucket.push(idleEntry);
    this.#idleCount += 1;

    if (toClose.length > 0) {
      await Promise.all(toClose.map((harness) => this.#closeTracked(harness)));
    }
  }

  #isExpired(entry: IdleEntry): boolean {
    return this.#idleTimeoutMs <= 0 || this.#now() - entry.idleSince >= this.#idleTimeoutMs;
  }

  #detachExpiredEntries(): IdleEntry[] {
    const expired: IdleEntry[] = [];
    for (const [key, bucket] of this.#idleByKey.entries()) {
      let writeIdx = 0;
      for (let readIdx = 0; readIdx < bucket.length; readIdx += 1) {
        const entry = bucket[readIdx]!;
        if (this.#isExpired(entry)) {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
          }
          this.#idleCount -= 1;
          this.#evictions += 1;
          expired.push(entry);
        } else {
          bucket[writeIdx] = entry;
          writeIdx += 1;
        }
      }
      bucket.length = writeIdx;
      if (bucket.length === 0) {
        this.#idleByKey.delete(key);
      }
    }
    return expired;
  }

  #detachOldestIdleEntry(): IdleEntry | undefined {
    let oldestKey: string | undefined;
    let oldestIndex = -1;
    let oldestEntry: IdleEntry | undefined;

    for (const [key, bucket] of this.#idleByKey.entries()) {
      for (let i = 0; i < bucket.length; i += 1) {
        const candidate = bucket[i]!;
        if (
          !oldestEntry ||
          candidate.idleSince < oldestEntry.idleSince ||
          (candidate.idleSince === oldestEntry.idleSince && candidate.seq < oldestEntry.seq)
        ) {
          oldestEntry = candidate;
          oldestKey = key;
          oldestIndex = i;
        }
      }
    }

    if (!oldestEntry || oldestKey === undefined || oldestIndex < 0) {
      return undefined;
    }

    const bucket = this.#idleByKey.get(oldestKey);
    if (!bucket) return undefined;
    bucket.splice(oldestIndex, 1);
    if (bucket.length === 0) {
      this.#idleByKey.delete(oldestKey);
    }
    if (oldestEntry.timer !== undefined) {
      clearTimeout(oldestEntry.timer);
      oldestEntry.timer = undefined;
    }
    this.#idleCount -= 1;
    return oldestEntry;
  }

  async #evictIdleEntry(target: IdleEntry): Promise<void> {
    const bucket = this.#idleByKey.get(target.key);
    if (!bucket) return;
    const idx = bucket.indexOf(target);
    if (idx < 0) return;

    bucket.splice(idx, 1);
    if (bucket.length === 0) {
      this.#idleByKey.delete(target.key);
    }
    if (target.timer !== undefined) {
      clearTimeout(target.timer);
      target.timer = undefined;
    }
    this.#idleCount -= 1;
    this.#evictions += 1;
    await this.#closeTracked(target.harness);
  }

  #closeTracked(harness: Harness): Promise<void> {
    const promise = Promise.resolve()
      .then(() => harness.close())
      .catch(() => undefined)
      .finally(() => {
        this.#pendingCloses.delete(promise);
      });
    this.#pendingCloses.add(promise);
    return promise;
  }
}

class PooledHarnessProxy implements Harness {
  readonly descriptor: HarnessDescriptor;
  readonly #pool: HarnessPool;
  readonly #cwd: string;

  #lease: HarnessLease | undefined;
  #initializing: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #inFlightPrompts = 0;
  #closed = false;

  constructor(pool: HarnessPool, descriptor: HarnessDescriptor, cwd: string) {
    this.#pool = pool;
    this.descriptor = descriptor;
    this.#cwd = cwd;
  }

  async initialize(): Promise<void> {
    if (this.#closed) {
      throw new Error(`Pooled harness "${this.descriptor.id}" is closed`);
    }
    if (this.#lease) return;
    if (this.#initializing) return this.#initializing;

    this.#initializing = this.#pool
      .acquire(this.descriptor, this.#cwd)
      .then(async (lease) => {
        if (this.#closed) {
          lease.markTainted();
          await lease.release();
          throw new Error(`Pooled harness "${this.descriptor.id}" is closed`);
        }
        this.#lease = lease;
      })
      .finally(() => {
        this.#initializing = undefined;
      });

    return this.#initializing;
  }

  async prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult> {
    if (this.#closed) {
      throw new Error(`Pooled harness "${this.descriptor.id}" is closed`);
    }
    await this.initialize();
    const lease = this.#lease;
    if (!lease || this.#closed) {
      throw new Error(`Pooled harness "${this.descriptor.id}" is closed`);
    }

    if (options.signal?.aborted) {
      lease.markTainted();
    }

    this.#inFlightPrompts += 1;
    try {
      const result = await lease.harness.prompt(options);
      if (result.stopReason === "cancelled" || options.signal?.aborted) {
        lease.markTainted();
      }
      return result;
    } catch (error) {
      lease.markTainted();
      throw error;
    } finally {
      this.#inFlightPrompts = Math.max(0, this.#inFlightPrompts - 1);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const lease = this.#lease;
    if (!lease) return;
    lease.markTainted();
    await lease.harness.cancel(sessionId);
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;

    this.#closing = (async () => {
      if (this.#initializing) {
        await this.#initializing.catch(() => undefined);
      }
      const lease = this.#lease;
      this.#lease = undefined;
      if (lease) {
        if (this.#inFlightPrompts > 0) {
          lease.markTainted();
        }
        await lease.release();
      }
    })();

    try {
      await this.#closing;
    } finally {
      this.#closing = undefined;
    }
  }
}

/**
 * `HarnessProvider` decorator backed by `HarnessPool`.
 *
 * Each `create()` call returns a lightweight proxy `Harness` that acquires an
 * already-initialized process on `initialize()` and returns it to the idle pool
 * on `close()` unless the lease was tainted by an error, cancellation, or abort.
 */
export class PooledHarnessProvider implements HarnessProvider {
  readonly pool: HarnessPool;

  constructor(inner: HarnessProvider, options: HarnessPoolOptions = {}) {
    this.pool = new HarnessPool(inner, options);
  }

  create(descriptor: HarnessDescriptor, cwd: string): Harness {
    return new PooledHarnessProxy(this.pool, descriptor, cwd);
  }

  getStats(): HarnessPoolStats {
    return this.pool.getStats();
  }

  async dispose(): Promise<void> {
    await this.pool.dispose();
  }

  async closeAll(): Promise<void> {
    await this.pool.closeAll();
  }
}

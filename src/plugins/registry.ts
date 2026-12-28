import {
  PLUGIN_API_VERSION,
  type ContributionOf,
  type Disposer,
  type HookContribution,
  type HookNext,
  type MaybePromise,
  type Plugin,
  type PluginActivationResult,
  type PluginContext,
  type PluginContribution,
  type PluginContributionKind,
  type PluginContributionMap,
  type PluginManifest,
  type SequentialHookHandler,
  type WaterfallHookHandler
} from "./types.js";

/** A plugin with the same id is already active or activating. */
export class DuplicatePluginError extends Error {
  constructor(readonly pluginId: string) {
    super(`plugin "${pluginId}" is already registered`);
    this.name = "DuplicatePluginError";
  }
}

/** A contribution id is already used within the same kind. */
export class DuplicateContributionError extends Error {
  constructor(
    readonly kind: PluginContributionKind,
    readonly contributionId: string
  ) {
    super(
      `contribution "${kind}:${contributionId}" is already registered`
    );
    this.name = "DuplicateContributionError";
  }
}

/** The plugin manifest requests a host API this registry cannot provide. */
export class UnsupportedPluginApiVersionError extends Error {
  constructor(readonly received: unknown) {
    super(
      `unsupported plugin apiVersion ${String(received)}; expected ${PLUGIN_API_VERSION}`
    );
    this.name = "UnsupportedPluginApiVersionError";
  }
}

/** A plugin attempted registration after its context was torn down. */
export class InactivePluginContextError extends Error {
  constructor(readonly pluginId: string) {
    super(`plugin "${pluginId}" context is no longer active`);
    this.name = "InactivePluginContextError";
  }
}

/** The registry cannot accept new activation after disposal. */
export class PluginRegistryDisposedError extends Error {
  constructor() {
    super("plugin registry is disposed");
    this.name = "PluginRegistryDisposedError";
  }
}

/** Handle returned by {@link PluginRegistry.activate}. */
export interface ActivatedPlugin {
  readonly manifest: PluginManifest;
  readonly disposed: boolean;
  /** Idempotently unwind the plugin's returned teardown and contributions. */
  dispose(): Promise<void>;
}

type PluginStatus = "activating" | "active" | "disposing" | "disposed";

interface Effect {
  active: boolean;
  readonly dispose: Disposer;
}

interface PluginRecord {
  readonly manifest: PluginManifest;
  readonly effects: Effect[];
  status: PluginStatus;
  disposal?: Promise<void>;
}

interface ContributionRecord {
  readonly contribution: PluginContribution;
  readonly pluginId: string;
  readonly sequence: number;
}

const KINDS: readonly PluginContributionKind[] = [
  "panel",
  "tool",
  "command",
  "hook",
  "harness",
  "theme",
  "renderer",
  "skill",
  "webview",
  "role"
];

function assertManifest(manifest: PluginManifest): PluginManifest {
  if (typeof manifest !== "object" || manifest === null) {
    throw new TypeError("plugin manifest must be an object");
  }
  if (
    typeof manifest.id !== "string" ||
    manifest.id.trim().length === 0 ||
    manifest.id.trim() !== manifest.id
  ) {
    throw new TypeError("plugin manifest id must be a non-empty string without edge whitespace");
  }
  if (
    typeof manifest.version !== "string" ||
    manifest.version.trim().length === 0 ||
    manifest.version.trim() !== manifest.version
  ) {
    throw new TypeError(
      "plugin manifest version must be a non-empty string without edge whitespace"
    );
  }
  if (manifest.apiVersion !== PLUGIN_API_VERSION) {
    throw new UnsupportedPluginApiVersionError(manifest.apiVersion);
  }
  return Object.freeze({
    id: manifest.id,
    version: manifest.version,
    apiVersion: manifest.apiVersion
  });
}

function normalizeTeardown(
  result: PluginActivationResult
): Disposer | undefined {
  if (result === undefined) return undefined;
  if (typeof result === "function") return result;
  if (
    typeof result === "object" &&
    result !== null &&
    typeof result.dispose === "function"
  ) {
    return () => result.dispose();
  }
  throw new TypeError(
    "plugin activate() must return void, a disposer function, or an object with dispose()"
  );
}

/**
 * Trusted in-process plugin host.
 *
 * P0 intentionally has no module loading, service replacement, sandbox, or
 * dependency injection. It owns lifecycle and typed contribution lookup only.
 */
export class PluginRegistry {
  readonly #plugins = new Map<string, PluginRecord>();
  readonly #activationOrder: PluginRecord[] = [];
  readonly #contributions = new Map<
    PluginContributionKind,
    Map<string, ContributionRecord>
  >(KINDS.map((kind) => [kind, new Map<string, ContributionRecord>()]));
  #sequence = 0;
  #disposeTask: Promise<void> | undefined;
  #disposed = false;

  /** Activate one trusted plugin transactionally. */
  async activate(plugin: Plugin): Promise<ActivatedPlugin> {
    if (this.#disposed) throw new PluginRegistryDisposedError();

    const manifest = assertManifest(plugin.manifest);
    if (this.#plugins.has(manifest.id)) {
      throw new DuplicatePluginError(manifest.id);
    }

    const record: PluginRecord = {
      manifest,
      effects: [],
      status: "activating"
    };
    this.#plugins.set(manifest.id, record);

    try {
      const result = await plugin.activate(this.#createContext(record));
      const teardown = normalizeTeardown(result);
      if (teardown !== undefined) {
        record.effects.push({ active: true, dispose: teardown });
      }
      if (this.#disposed) throw new PluginRegistryDisposedError();
      record.status = "active";
      this.#activationOrder.push(record);
    } catch (error) {
      const rollbackErrors = await this.#runEffects(record);
      record.status = "disposed";
      if (this.#plugins.get(manifest.id) === record) {
        this.#plugins.delete(manifest.id);
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `plugin "${manifest.id}" activation failed and rollback reported ${rollbackErrors.length} error(s)`,
          { cause: error }
        );
      }
      throw error;
    }

    return Object.freeze({
      manifest,
      get disposed(): boolean {
        return record.status === "disposed";
      },
      dispose: () => this.#disposeRecord(record)
    });
  }

  /** List active contributions in registration order, optionally for one kind. */
  list(): readonly PluginContribution[];
  list<K extends PluginContributionKind>(
    kind: K
  ): readonly PluginContributionMap[K][];
  list<K extends PluginContributionKind>(
    kind?: K
  ): readonly PluginContribution[] | readonly PluginContributionMap[K][] {
    if (kind !== undefined) {
      return Object.freeze(
        [...(this.#contributions.get(kind)?.values() ?? [])].map(
          ({ contribution }) => contribution as PluginContributionMap[K]
        )
      );
    }
    return Object.freeze(
      KINDS.flatMap(
        (candidate) => [...(this.#contributions.get(candidate)?.values() ?? [])]
      )
        .sort((left, right) => left.sequence - right.sequence)
        .map(({ contribution }) => contribution)
    );
  }

  /** Resolve one contribution by kind and stable id. */
  get<K extends PluginContributionKind>(
    kind: K,
    id: string
  ): ContributionOf<K> | undefined {
    return this.#contributions.get(kind)?.get(id)?.contribution as
      | ContributionOf<K>
      | undefined;
  }

  /** List active plugin manifests in activation order. */
  listPlugins(): readonly PluginManifest[] {
    return Object.freeze(this.#activationOrder.map((record) => record.manifest));
  }

  /**
   * Run sequential hooks for an event in `order` then registration order.
   * A handler may replace the value; returning void observes without replacing.
   */
  async runHooks<T>(event: string, input: T): Promise<T> {
    const hooks = this.#hooksFor(event, "sequential");
    let value = input;
    for (const hook of hooks) {
      const handler = hook.handler as SequentialHookHandler<T>;
      const next = await handler(value);
      if (next !== undefined) value = next;
    }
    return value;
  }

  /**
   * Run waterfall hooks for an event as around-middleware. A hook that does not
   * call `next` short-circuits lower-priority hooks and the terminal.
   */
  async runWaterfall<T>(
    event: string,
    input: T,
    terminal?: (value: T) => MaybePromise<T>
  ): Promise<T> {
    const hooks = this.#hooksFor(event, "waterfall");
    let index = 0;

    const dispatch = async (value: T): Promise<T> => {
      const hook = hooks[index++];
      if (hook === undefined) {
        return terminal === undefined ? value : terminal(value);
      }

      let nextCalled = false;
      let downstream: { readonly value: T } | undefined;
      const next: HookNext<T> = async (nextValue?: T): Promise<T> => {
        if (nextCalled) throw new Error("waterfall next() called more than once");
        nextCalled = true;
        const resolved = await dispatch(nextValue === undefined ? value : nextValue);
        downstream = { value: resolved };
        return resolved;
      };

      const handler = hook.handler as WaterfallHookHandler<T>;
      const result = await handler(value, next);
      if (result !== undefined) return result;
      return downstream?.value ?? value;
    };

    return dispatch(input);
  }

  /** Dispose every active plugin in reverse activation order. */
  async dispose(): Promise<void> {
    if (this.#disposeTask !== undefined) return this.#disposeTask;
    this.#disposed = true;
    this.#disposeTask = (async () => {
      const errors: unknown[] = [];
      const records = this.#activationOrder.splice(0).reverse();
      for (const record of records) {
        try {
          await this.#disposeRecord(record);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `plugin registry disposal reported ${errors.length} error(s)`
        );
      }
    })();
    return this.#disposeTask;
  }

  #createContext(record: PluginRecord): PluginContext {
    return Object.freeze({
      manifest: record.manifest,
      register: <K extends PluginContributionKind>(
        contribution: PluginContributionMap[K]
      ): Disposer => this.#register(record, contribution),
      onDispose: (dispose: Disposer): Disposer =>
        this.#addEffect(record, dispose)
    });
  }

  #register<K extends PluginContributionKind>(
    record: PluginRecord,
    contribution: PluginContributionMap[K]
  ): Disposer {
    this.#assertMutable(record);
    if (typeof contribution !== "object" || contribution === null) {
      throw new TypeError("plugin contribution must be an object");
    }
    if (
      typeof contribution.id !== "string" ||
      contribution.id.trim().length === 0 ||
      contribution.id.trim() !== contribution.id
    ) {
      throw new TypeError(
        "plugin contribution id must be a non-empty string without edge whitespace"
      );
    }
    const kind = contribution.kind;
    const entries = this.#contributions.get(kind);
    if (entries === undefined) {
      throw new TypeError(`unsupported contribution kind "${String(kind)}"`);
    }
    if (entries.has(contribution.id)) {
      throw new DuplicateContributionError(kind, contribution.id);
    }

    const registration: ContributionRecord = {
      contribution: contribution as PluginContribution,
      pluginId: record.manifest.id,
      sequence: this.#sequence++
    };
    entries.set(contribution.id, registration);

    let registered = true;
    return this.#addEffect(record, () => {
      if (!registered) return;
      registered = false;
      const current = entries.get(contribution.id);
      if (current === registration) entries.delete(contribution.id);
    });
  }

  #addEffect(record: PluginRecord, dispose: Disposer): Disposer {
    this.#assertMutable(record);
    const effect: Effect = { active: true, dispose };
    record.effects.push(effect);
    return () => this.#runEffect(effect);
  }

  async #runEffect(effect: Effect): Promise<void> {
    if (!effect.active) return;
    effect.active = false;
    await effect.dispose();
  }

  async #runEffects(record: PluginRecord): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const effect of record.effects.splice(0).reverse()) {
      try {
        await this.#runEffect(effect);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  #disposeRecord(record: PluginRecord): Promise<void> {
    if (record.disposal !== undefined) return record.disposal;
    if (record.status === "disposed") return Promise.resolve();

    record.status = "disposing";
    record.disposal = (async () => {
      const errors = await this.#runEffects(record);
      record.status = "disposed";
      if (this.#plugins.get(record.manifest.id) === record) {
        this.#plugins.delete(record.manifest.id);
      }
      const orderIndex = this.#activationOrder.indexOf(record);
      if (orderIndex >= 0) this.#activationOrder.splice(orderIndex, 1);
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `plugin "${record.manifest.id}" disposal reported ${errors.length} error(s)`
        );
      }
    })();
    return record.disposal;
  }

  #assertMutable(record: PluginRecord): void {
    if (
      this.#disposed ||
      (record.status !== "activating" && record.status !== "active")
    ) {
      throw new InactivePluginContextError(record.manifest.id);
    }
  }

  #hooksFor<T>(
    event: string,
    mode: "sequential" | "waterfall"
  ): readonly HookContribution<T>[] {
    const entries = this.#contributions.get("hook");
    if (entries === undefined) return [];
    return [...entries.values()]
      .filter(({ contribution }) => {
        if (contribution.kind !== "hook" || contribution.event !== event) {
          return false;
        }
        return (contribution.mode ?? "sequential") === mode;
      })
      .sort((left, right) => {
        const leftHook = left.contribution as HookContribution<T>;
        const rightHook = right.contribution as HookContribution<T>;
        return (
          (leftHook.order ?? 0) - (rightHook.order ?? 0) ||
          left.sequence - right.sequence
        );
      })
      .map(({ contribution }) => contribution as HookContribution<T>);
  }
}

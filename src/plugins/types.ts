import type { HarnessDescriptor } from "../adapters/types.js";
import type { RoleTemplateInput } from "../orchestrator/roles.js";
import type { TuiThemePalette } from "../tui/theme.js";

/** Version of the in-process plugin contract implemented by this repository. */
export const PLUGIN_API_VERSION = 1 as const;

/** The only plugin API version accepted by the P0 registry. */
export type PluginApiVersion = typeof PLUGIN_API_VERSION;

/** A value that may be synchronous or asynchronous. */
export type MaybePromise<T> = T | PromiseLike<T>;

/** Idempotent cleanup callback owned by a plugin. */
export type Disposer = () => MaybePromise<void>;

/** Object form accepted for compatibility with conventional disposable APIs. */
export interface Disposable {
  dispose(): MaybePromise<void>;
}

/** Value a plugin may return from `activate` to own teardown work. */
export type PluginActivationResult = void | Disposer | Disposable;

/** Stable identity and compatibility metadata for one plugin. */
export interface PluginManifest {
  /** Globally unique plugin identity, for example `@ateam/plugin-sessions`. */
  readonly id: string;
  /** Informational plugin release version. P0 does not perform range resolution. */
  readonly version: string;
  /** Host plugin API version. Must equal {@link PLUGIN_API_VERSION}. */
  readonly apiVersion: PluginApiVersion;
}

/** A trusted, in-process plugin. */
export interface Plugin {
  readonly manifest: PluginManifest;
  activate(context: PluginContext): MaybePromise<PluginActivationResult>;
}

/** Built-in contribution kinds understood by the plugin host. */
export type PluginContributionKind =
  | "panel"
  | "tool"
  | "command"
  | "hook"
  | "harness"
  | "theme"
  | "renderer"
  | "skill"
  | "webview"
  | "role";

/** A UI panel placement in the ATeam workbench. */
export type PanelLocation = "left" | "right" | "bottom";

interface ContributionBase<K extends PluginContributionKind> {
  /** Stable identity, unique within its contribution kind. */
  readonly id: string;
  readonly kind: K;
}

/** A panel shell. Rendering stays opaque so the registry has no UI dependency. */
export interface PanelContribution extends ContributionBase<"panel"> {
  readonly title: string;
  readonly location: PanelLocation;
  readonly render: () => unknown;
}

/** Context passed to a tool handler by the eventual tool host. */
export interface ToolExecutionContext {
  readonly signal?: AbortSignal;
}

/** A model-callable tool contribution. */
export interface ToolContribution extends ContributionBase<"tool"> {
  readonly name: string;
  readonly description?: string;
  execute(args: unknown, context: ToolExecutionContext): MaybePromise<unknown>;
}

/** A human-invoked command contribution. */
export interface CommandContribution extends ContributionBase<"command"> {
  /** Command spelling without a leading slash. */
  readonly name: string;
  readonly description: string;
  execute(input: string): MaybePromise<unknown>;
}

/** Continuation supplied to waterfall hooks. */
export type HookNext<T> = (value?: T) => MaybePromise<T>;

/** Ordered observer/transformer hook. A void result keeps the current value. */
export type SequentialHookHandler<T = unknown> = (
  value: T
) => MaybePromise<T | void>;

/**
 * Around-middleware hook. Call `next` to continue; return without calling it to
 * short-circuit. The next hook receives the value passed to `next`.
 */
export type WaterfallHookHandler<T = unknown> = (
  value: T,
  next: HookNext<T>
) => MaybePromise<T | void>;

/** A hook executed in registration/order sequence. */
export interface SequentialHookContribution<T = unknown>
  extends ContributionBase<"hook"> {
  readonly event: string;
  /** Lower values run first; ties fall back to registration order. */
  readonly order?: number;
  readonly mode?: "sequential";
  readonly handler: SequentialHookHandler<T>;
}

/** A hook composed as around-middleware. */
export interface WaterfallHookContribution<T = unknown>
  extends ContributionBase<"hook"> {
  readonly event: string;
  /** Lower values run outermost first; ties fall back to registration order. */
  readonly order?: number;
  readonly mode: "waterfall";
  readonly handler: WaterfallHookHandler<T>;
}

/** All hook shapes understood by the P0 dispatcher. */
export type HookContribution<T = unknown> =
  | SequentialHookContribution<T>
  | WaterfallHookContribution<T>;

/** An ACP harness exposed by a plugin. */
export interface HarnessContribution extends ContributionBase<"harness"> {
  readonly descriptor: HarnessDescriptor;
}

/** A custom TUI/Web color theme palette contributed by a plugin. */
export interface ThemeContribution extends ContributionBase<"theme"> {
  /** Short theme name usable via `/theme <name>` (e.g. "nord", "dracula"). */
  readonly name: string;
  readonly label?: string;
  /** Base built-in palette to extend ("dark" by default). */
  readonly base?: "dark" | "light";
  readonly palette: Partial<TuiThemePalette>;
}

/** Input passed to custom transcript block renderers. */
export interface TranscriptRenderInput {
  readonly kind: string;
  readonly text: string;
  readonly taskId?: string;
}

/** A hot-pluggable transcript message/block renderer contribution. */
export interface RendererContribution extends ContributionBase<"renderer"> {
  /** Lower values run first; ties fall back to registration order. */
  readonly priority?: number;
  match(entry: TranscriptRenderInput): boolean;
  /** Return transformed Markdown/plain text, or null to fall through. */
  render(entry: TranscriptRenderInput): string | null;
}

/** A reusable SKILL.md-compatible workflow skill contributed by a plugin. */
export interface SkillContribution extends ContributionBase<"skill"> {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly tags?: readonly string[];
  readonly sourcePath?: string;
}

/** A dual-surface Mini App web view + optional JSON API contributed by a plugin. */
export interface WebViewContribution extends ContributionBase<"webview"> {
  readonly title: string;
  readonly route?: string;
  renderHtml(context: { readonly token: string }): MaybePromise<string>;
  handleApi?(request: {
    readonly method: string;
    readonly subpath: string;
    readonly body: unknown;
  }): MaybePromise<{ readonly status: number; readonly body: unknown }>;
}

/** A reusable Agent role template contributed by a plugin. */
export interface RoleContribution extends ContributionBase<"role"> {
  readonly template: RoleTemplateInput;
}

/** Typed lookup map used by registration and query overloads. */
export interface PluginContributionMap {
  readonly panel: PanelContribution;
  readonly tool: ToolContribution;
  readonly command: CommandContribution;
  readonly hook: HookContribution;
  readonly harness: HarnessContribution;
  readonly theme: ThemeContribution;
  readonly renderer: RendererContribution;
  readonly skill: SkillContribution;
  readonly webview: WebViewContribution;
  readonly role: RoleContribution;
}

/** Union of every contribution accepted by the P0 registry. */
export type PluginContribution =
  PluginContributionMap[PluginContributionKind];

/** Resolve one contribution kind to its strict shape. */
export type ContributionOf<K extends PluginContributionKind> =
  PluginContributionMap[K];

/** Capabilities exposed to an activating plugin. */
export interface PluginContext {
  readonly manifest: PluginManifest;
  /** Add one owned contribution. The returned disposer removes exactly it. */
  register<K extends PluginContributionKind>(
    contribution: PluginContributionMap[K]
  ): Disposer;
  /** Add arbitrary cleanup owned by this plugin. The returned disposer removes it. */
  onDispose(dispose: Disposer): Disposer;
}

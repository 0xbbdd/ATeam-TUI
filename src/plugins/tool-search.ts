import { estimateTokens } from "../session/compaction.js";
import type { ToolContribution, ToolExecutionContext } from "./types.js";

export interface DeferredToolSpec {
  readonly name: string;
  readonly server: string;
  readonly description: string;
  readonly schema?: Record<string, unknown>;
  readonly tool: ToolContribution;
}

export interface ToolSearchOptions {
  /** Max inline extension tools before deferring all extension tools together. Default: 64. */
  readonly maxInlineTools?: number;
  /** Max estimated schema tokens for inline extension tools. Default: 27_500. */
  readonly maxInlineTokens?: number;
}

export interface ToolSearchWindowSnapshot {
  readonly mode: "inline" | "deferred";
  readonly inlineTools: readonly DeferredToolSpec[];
  readonly deferredTools: readonly DeferredToolSpec[];
  readonly catalogText: string;
  readonly estimatedInlineTokens: number;
  readonly frozenAtTurn: number;
}

export interface ToolSearchHit {
  readonly name: string;
  readonly server: string;
  readonly description: string;
  readonly score: number;
  readonly schema?: Record<string, unknown>;
}

export const DEFAULT_MAX_INLINE_TOOLS = 64;
export const DEFAULT_MAX_INLINE_TOKENS = 27_500;

/**
 * MiniMax Code-inspired Tool Search engine with:
 * 1. Dual deferral threshold (maxInlineTools / maxInlineTokens)
 * 2. WindowFreeze: freezes inline declarations & compact catalog per compaction
 *    window so mid-window plugin/MCP changes never invalidate prefix cache;
 *    changes arrive as trailing user-message notices.
 * 3. Client-side BM25 search over tool names, servers, descriptions & schemas
 * 4. Lossless round-trip argument repair (numeric/boolean/JSON string coercion)
 */
export class ToolSearchEngine {
  readonly #maxInlineTools: number;
  readonly #maxInlineTokens: number;
  #currentTools = new Map<string, DeferredToolSpec>();
  #frozenSnapshot: ToolSearchWindowSnapshot | null = null;
  #pendingNotices: string[] = [];
  #windowTurn = 0;

  constructor(options: ToolSearchOptions = {}) {
    this.#maxInlineTools = Math.max(1, options.maxInlineTools ?? DEFAULT_MAX_INLINE_TOOLS);
    this.#maxInlineTokens = Math.max(500, options.maxInlineTokens ?? DEFAULT_MAX_INLINE_TOKENS);
  }

  /**
   * Synchronizes the active tool pool. If a compaction window is already frozen,
   * the frozen prefix stays byte-identical and changes are recorded as trailing
   * availability notices (zero prefix-cache miss!).
   */
  syncTools(tools: readonly ToolContribution[], serverResolver?: (tool: ToolContribution) => string): void {
    const nextMap = new Map<string, DeferredToolSpec>();
    for (const tool of tools) {
      const server = serverResolver
        ? serverResolver(tool)
        : inferToolServer(tool.name, tool.id);
      nextMap.set(tool.name, {
        name: tool.name,
        server,
        description: tool.description ?? "",
        tool
      });
    }

    if (this.#frozenSnapshot) {
      const added: string[] = [];
      const removed: string[] = [];
      for (const name of nextMap.keys()) {
        if (!this.#currentTools.has(name)) added.push(name);
      }
      for (const name of this.#currentTools.keys()) {
        if (!nextMap.has(name)) removed.push(name);
      }
      if (added.length > 0) {
        this.#pendingNotices.push(
          `[Tool availability notice] Added tools (use tool_search to inspect): ${added.join(", ")}`
        );
      }
      if (removed.length > 0) {
        this.#pendingNotices.push(
          `[Tool availability notice] Removed tools (no longer available): ${removed.join(", ")}`
        );
      }
    }

    this.#currentTools = nextMap;
  }

  /**
   * Returns the frozen window snapshot (creating and freezing it on first call
   * of a compaction window so tool declarations + catalog remain byte-identical).
   */
  getWindowSnapshot(): ToolSearchWindowSnapshot {
    if (this.#frozenSnapshot) return this.#frozenSnapshot;
    const all = [...this.#currentTools.values()].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const totalTokens = all.reduce(
      (sum, item) => sum + estimateToolSpecTokens(item),
      0
    );
    const shouldDefer =
      all.length > this.#maxInlineTools || totalTokens > this.#maxInlineTokens;
    const inlineTools = shouldDefer ? [] : all;
    const deferredTools = shouldDefer ? all : [];
    const catalogText = shouldDefer ? buildCompactToolCatalog(all) : "";

    this.#frozenSnapshot = {
      mode: shouldDefer ? "deferred" : "inline",
      inlineTools,
      deferredTools,
      catalogText,
      estimatedInlineTokens: shouldDefer ? estimateTokens(catalogText) : totalTokens,
      frozenAtTurn: this.#windowTurn
    };
    return this.#frozenSnapshot;
  }

  /** Drains trailing mid-window change notices to append to the next user turn. */
  consumeTrailingNotices(): string[] {
    if (this.#pendingNotices.length === 0) return [];
    const drained = [...this.#pendingNotices];
    this.#pendingNotices = [];
    return drained;
  }

  /** Resets the freeze boundary when a compaction window closes and restarts. */
  resetWindow(nextTurn = this.#windowTurn + 1): void {
    this.#windowTurn = nextTurn;
    this.#frozenSnapshot = null;
    this.#pendingNotices = [];
  }

  /**
   * Ranks currently available tools using BM25 over name, server, and description,
   * with exact-name boost so exact catalog lookups always rank #1.
   */
  search(query: string, limit = 8): ToolSearchHit[] {
    const trimmed = query.trim();
    const docs = [...this.#currentTools.values()];
    if (docs.length === 0) return [];
    if (trimmed.length === 0) {
      return docs.slice(0, limit).map((item) => ({
        name: item.name,
        server: item.server,
        description: item.description,
        score: 1,
        ...(item.schema ? { schema: item.schema } : {})
      }));
    }

    const queryLower = trimmed.toLowerCase();
    const queryTerms = tokenizeForBm25(trimmed);
    if (queryTerms.length === 0) return [];

    const tokenizedDocs = docs.map((doc) => ({
      doc,
      tokens: tokenizeForBm25(
        `${doc.name} ${doc.name.replace(/[_.-]/g, " ")} ${doc.server} ${doc.description}`
      )
    }));

    const avgDocLen =
      tokenizedDocs.reduce((sum, item) => sum + item.tokens.length, 0) /
      Math.max(1, tokenizedDocs.length);
    const df = new Map<string, number>();
    for (const term of new Set(queryTerms)) {
      let count = 0;
      for (const item of tokenizedDocs) {
        if (item.tokens.includes(term)) count += 1;
      }
      df.set(term, count);
    }

    const k1 = 1.5;
    const b = 0.75;
    const n = tokenizedDocs.length;

    const scored: ToolSearchHit[] = [];
    for (const { doc, tokens } of tokenizedDocs) {
      let score = 0;
      if (doc.name.toLowerCase() === queryLower) {
        score += 100;
      } else if (doc.name.toLowerCase().includes(queryLower)) {
        score += 20;
      } else if (doc.server.toLowerCase() === queryLower) {
        score += 12;
      }

      const tf = new Map<string, number>();
      for (const token of tokens) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
      }

      for (const term of queryTerms) {
        const freq = tf.get(term) ?? 0;
        if (freq === 0) continue;
        const docFreq = df.get(term) ?? 0;
        const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
        const denom = freq + k1 * (1 - b + (b * tokens.length) / Math.max(1, avgDocLen));
        score += idf * ((freq * (k1 + 1)) / denom);
      }

      if (score > 0) {
        scored.push({
          name: doc.name,
          server: doc.server,
          description: doc.description,
          score,
          ...(doc.schema ? { schema: doc.schema } : {})
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return scored.slice(0, Math.max(1, limit));
  }

  /**
   * Executes a deferred tool by name after applying lossless round-trip type
   * coercion on arguments (e.g., `"42"` -> `42`, `"true"` -> `true`, JSON arrays).
   */
  async invoke(
    name: string,
    rawArgs: unknown,
    context: ToolExecutionContext = {}
  ): Promise<unknown> {
    const entry = this.#currentTools.get(name);
    if (!entry) {
      throw new Error(`Deferred tool "${name}" is not available.`);
    }
    const repairedArgs = repairDeferredArguments(rawArgs);
    return await entry.tool.execute(repairedArgs, context);
  }
}

/**
 * Lossless round-trip argument repair for deferred tool calls sent without an
 * inline JSON Schema: coerces stringified numbers, booleans, null, and JSON
 * arrays/objects back into structured values while preserving strings that would
 * lose information (like leading-zero IDs `"007"`).
 */
export function repairDeferredArguments(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (trimmed === "null") return null;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) || trimmed.includes(".")) {
        return parsed;
      }
    }
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        return repairDeferredArguments(JSON.parse(trimmed));
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => repairDeferredArguments(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = repairDeferredArguments(v);
    }
    return out;
  }
  return value;
}

export function buildCompactToolCatalog(
  tools: readonly DeferredToolSpec[],
  maxLineNamesPerServer = 8
): string {
  if (tools.length === 0) return "";
  const byServer = new Map<string, DeferredToolSpec[]>();
  for (const item of tools) {
    const bucket = byServer.get(item.server) ?? [];
    bucket.push(item);
    byServer.set(item.server, bucket);
  }
  const lines = [
    `<deferred_tools count="${tools.length}" hint="Use tool_search to inspect parameters and tool_invoke to call.">`
  ];
  for (const [server, list] of [...byServer.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    if (list.length <= maxLineNamesPerServer) {
      lines.push(`- ${server} (${list.length}): ${list.map((t) => t.name).join(", ")}`);
    } else {
      lines.push(`- ${server}: ${list.length} tools (search "${server}" to list)`);
    }
  }
  lines.push("</deferred_tools>");
  return lines.join("\n");
}

function estimateToolSpecTokens(spec: DeferredToolSpec): number {
  const schemaChars = spec.schema ? JSON.stringify(spec.schema).length : 120;
  return estimateTokens(`${spec.name} ${spec.description}`) + Math.ceil(schemaChars / 3.5);
}

function inferToolServer(name: string, id: string): string {
  const mcpMatch = name.match(/^mcp__([^_]+)__/);
  if (mcpMatch?.[1]) return mcpMatch[1];
  const prefixMatch = name.match(/^([a-z0-9-]+)[.:/]/i);
  if (prefixMatch?.[1]) return prefixMatch[1].toLowerCase();
  const idPrefix = id.split(/[:/]/)[0];
  return idPrefix && idPrefix.length > 0 ? idPrefix : "plugins";
}

function tokenizeForBm25(text: string): string[] {
  const lowered = text.toLowerCase();
  const tokens: string[] = [];
  for (const match of lowered.matchAll(/[a-z0-9]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{1,2}/gu)) {
    tokens.push(match[0]);
  }
  return tokens;
}

import { resolve } from "node:path";
import type { OrchestratorEvent } from "../protocol/events.js";
import type {
  AppendSessionMessageInput,
  SqliteRunStore,
  StoredRun,
  StoredSession,
  StoredSessionMessage
} from "../storage/store.js";
import {
  buildFallbackSemanticSummary,
  compressHistoricalContent,
  estimateMessageTokens,
  estimateTokens,
  truncateByTokens,
  type ContextSummarizer
} from "./compaction.js";
import { ConstraintLedger } from "./ledger.js";

export interface SessionManagerOptions {
  /** Number of recent messages retained verbatim in prompt context. */
  recentMessageWindow?: number;
  /** Message-count threshold at which older messages are compacted. */
  compactionThreshold?: number;
  /** Legacy max character cap for summary (converted to token cap if maxSummaryTokens omitted). */
  maxSummaryChars?: number;
  /** Total token budget for injected conversation context (summary + recent messages). */
  contextBudgetTokens?: number;
  /** Token count at which background async compaction triggers (L_soft). */
  softCompactionTriggerTokens?: number;
  /** Token count at which synchronous compaction triggers (L_hard). */
  compactionTriggerTokens?: number;
  /** Maximum estimated tokens for the compacted semantic summary. */
  maxSummaryTokens?: number;
  /** Optional LLM semantic summarizer used for async compaction. */
  summarizer?: ContextSummarizer;
}

export interface SessionContextUsage {
  readonly totalMessages: number;
  readonly compactedMessages: number;
  readonly recentMessages: number;
  readonly summaryTokens: number;
  readonly recentTokens: number;
  readonly totalTokens: number;
  readonly budgetTokens: number;
  readonly utilizationPct: number;
  readonly needsCompaction: boolean;
}

export interface SessionContextSnapshot {
  readonly session: StoredSession;
  readonly summary: string | null;
  readonly recentMessages: readonly StoredSessionMessage[];
  readonly usage: SessionContextUsage;
}

export interface SessionCompactionOptions {
  readonly force?: boolean;
  readonly keepRecent?: number;
  readonly focus?: string;
  readonly signal?: AbortSignal;
  readonly summarizer?: ContextSummarizer;
}

export interface SessionCompactionResult {
  readonly sessionId: string;
  readonly strategy: "llm" | "fallback" | "noop";
  readonly compactedCount: number;
  readonly retainedCount: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly savedTokens: number;
  readonly summary: string;
  readonly usage: SessionContextUsage;
}

export interface SessionDetail {
  readonly session: StoredSession;
  readonly messages: readonly StoredSessionMessage[];
  readonly runs: readonly StoredRun[];
}

export const DEFAULT_RECENT_WINDOW = 12;
export const DEFAULT_COMPACTION_THRESHOLD = 24;
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 12_000;
export const DEFAULT_MAX_SUMMARY_TOKENS = 1_200;

/**
 * Manages multi-turn conversation sessions backed by SQLite so session history
 * survives restarts and harness switches, with token-level budgeting, verbose
 * code/tool compression, and LLM semantic compaction.
 */
export class SessionManager {
  readonly #store: SqliteRunStore;
  readonly #ledger: ConstraintLedger;
  readonly #recentWindow: number;
  readonly #compactionThreshold: number;
  readonly #contextBudgetTokens: number;
  readonly #softTriggerTokens: number;
  readonly #compactionTriggerTokens: number;
  readonly #maxSummaryTokens: number;
  readonly #summarizer: ContextSummarizer | undefined;
  readonly #inFlightCompactions = new Map<string, Promise<SessionCompactionResult>>();

  constructor(store: SqliteRunStore, options: SessionManagerOptions = {}) {
    this.#store = store;
    this.#ledger = new ConstraintLedger(store);
    this.#recentWindow = Math.max(
      2,
      options.recentMessageWindow ?? DEFAULT_RECENT_WINDOW
    );
    this.#compactionThreshold = Math.max(
      this.#recentWindow + 4,
      options.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD
    );
    this.#contextBudgetTokens = Math.max(
      600,
      options.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
    );
    this.#compactionTriggerTokens = Math.max(
      400,
      Math.min(
        this.#contextBudgetTokens,
        options.compactionTriggerTokens ??
          Math.floor(this.#contextBudgetTokens * 0.85)
      )
    );
    this.#softTriggerTokens = Math.max(
      300,
      Math.min(
        this.#compactionTriggerTokens,
        options.softCompactionTriggerTokens ??
          Math.floor(this.#contextBudgetTokens * 0.65)
      )
    );
    const derivedSummaryTokens =
      options.maxSummaryTokens ??
      (options.maxSummaryChars !== undefined
        ? Math.max(120, Math.floor(options.maxSummaryChars / 3))
        : DEFAULT_MAX_SUMMARY_TOKENS);
    this.#maxSummaryTokens = Math.max(120, derivedSummaryTokens);
    this.#summarizer = options.summarizer;
  }

  get ledger(): ConstraintLedger {
    return this.#ledger;
  }

  formatLedger(sessionId: string): string {
    return this.#ledger.formatForPrompt(sessionId);
  }

  searchHistory(
    sessionId: string,
    query: string,
    limit = 8
  ): StoredSessionMessage[] {
    return this.#store.searchSessionMessages(sessionId, query, limit);
  }

  /**
   * Dual-watermark compaction scheduler (MiniMax Code L_soft / L_hard):
   * - Below L_soft: no-op.
   * - Between L_soft and L_hard: triggers deduplicated non-blocking background
   *   compaction so the current turn suffers zero latency and next turn picks
   *   up the refreshed summary without losing Constraint Ledger entries.
   * - Above L_hard: awaits compaction synchronously to protect context budget.
   */
  scheduleDualWatermarkCompaction(
    sessionId: string,
    options: Omit<SessionCompactionOptions, "force"> = {}
  ): {
    mode: "noop" | "background" | "blocking";
    promise?: Promise<SessionCompactionResult>;
  } {
    const session = this.#store.getSession(sessionId);
    if (!session) return { mode: "noop" };
    const allMessages = this.#store.listSessionMessages(sessionId);
    const uncompacted = this.#uncompactedMessages(session, allMessages);
    if (uncompacted.length < 3) return { mode: "noop" };
    const rawTokens = this.#rawContextTokens(session, uncompacted);

    const hitHard =
      rawTokens >= this.#compactionTriggerTokens ||
      uncompacted.length > this.#compactionThreshold;
    const hitSoft =
      rawTokens >= this.#softTriggerTokens ||
      uncompacted.length >= Math.max(4, Math.floor(this.#compactionThreshold * 0.75));

    if (!hitHard && !hitSoft) return { mode: "noop" };

    let task = this.#inFlightCompactions.get(sessionId);
    if (!task) {
      const created = this.compactSession(sessionId, {
        ...options,
        force: true
      });
      const wrapped = created.finally(() => {
        if (this.#inFlightCompactions.get(sessionId) === wrapped) {
          this.#inFlightCompactions.delete(sessionId);
        }
      });
      this.#inFlightCompactions.set(sessionId, wrapped);
      void wrapped.catch(() => undefined);
      task = wrapped;
    }

    return {
      mode: hitHard ? "blocking" : "background",
      promise: task
    };
  }

  createSession(cwd: string, title?: string, id?: string): StoredSession {
    return this.#store.createSession({
      ...(id === undefined ? {} : { id }),
      cwd: resolve(cwd),
      title: deriveSessionTitle(title)
    });
  }

  ensureSession(
    sessionId: string | undefined,
    cwd: string,
    fallbackTitle?: string
  ): StoredSession {
    if (sessionId) {
      const existing = this.#store.getSession(sessionId);
      if (existing) {
        if (
          existing.title === "Untitled session" &&
          fallbackTitle &&
          fallbackTitle.trim().length > 0
        ) {
          return this.#store.updateSession(existing.id, {
            title: deriveSessionTitle(fallbackTitle)
          });
        }
        return existing;
      }
      return this.#store.createSession({
        id: sessionId,
        cwd: resolve(cwd),
        title: deriveSessionTitle(fallbackTitle)
      });
    }
    return this.createSession(cwd, fallbackTitle);
  }

  getSession(sessionId: string): StoredSession | null {
    return this.#store.getSession(sessionId);
  }

  listSessions(
    options: { cwd?: string; includeArchived?: boolean; limit?: number } = {}
  ): StoredSession[] {
    return this.#store.listSessions(options);
  }

  getSessionDetail(sessionId: string): SessionDetail | null {
    const session = this.#store.getSession(sessionId);
    if (!session) return null;
    return {
      session,
      messages: this.#store.listSessionMessages(sessionId),
      runs: this.#store.listRunsBySession(sessionId)
    };
  }

  renameSession(sessionId: string, title: string): StoredSession {
    return this.#store.updateSession(sessionId, {
      title: deriveSessionTitle(title)
    });
  }

  archiveSession(sessionId: string): StoredSession {
    return this.#store.updateSession(sessionId, {
      archivedAt: new Date().toISOString()
    });
  }

  deleteSession(sessionId: string): boolean {
    return this.#store.deleteSession(sessionId);
  }

  appendMessage(input: AppendSessionMessageInput): StoredSessionMessage {
    return this.#store.appendSessionMessage(input);
  }

  getMessages(
    sessionId: string,
    options: { limit?: number; afterSeq?: number } = {}
  ): StoredSessionMessage[] {
    return this.#store.listSessionMessages(sessionId, options);
  }

  /**
   * Computes current token usage & compaction readiness for a session without
   * mutating the database.
   */
  inspectContextUsage(
    sessionId: string,
    options: { maxRecentMessages?: number; maxTokens?: number } = {}
  ): SessionContextUsage | null {
    const session = this.#store.getSession(sessionId);
    if (!session) return null;
    const allMessages = this.#store.listSessionMessages(sessionId);
    return this.#computeUsage(session, allMessages, options);
  }

  /**
   * Synchronous context builder (backward-compatible). Uses structured fallback
   * compaction when over threshold and applies token-based budgeting with code
   * & tool payload compression.
   */
  buildContext(
    sessionId: string,
    options: {
      maxRecentMessages?: number;
      maxChars?: number;
      maxTokens?: number;
    } = {}
  ): SessionContextSnapshot | null {
    let session = this.#store.getSession(sessionId);
    if (!session) return null;

    const maxRecent = Math.max(
      1,
      options.maxRecentMessages ?? this.#recentWindow
    );
    const maxTokens = this.#resolveBudgetTokens(options);
    const allMessages = this.#store.listSessionMessages(sessionId);
    const uncompacted = this.#uncompactedMessages(session, allMessages);
    const rawTokens = this.#rawContextTokens(session, uncompacted);

    if (
      uncompacted.length > this.#compactionThreshold ||
      (uncompacted.length > maxRecent && rawTokens > this.#compactionTriggerTokens)
    ) {
      const older = uncompacted.slice(
        0,
        Math.max(0, uncompacted.length - maxRecent)
      );
      if (older.length > 0) {
        const compacted = buildFallbackSemanticSummary(
          session.summary,
          older,
          this.#maxSummaryTokens
        );
        const newWatermark = older.at(-1)?.seq ?? session.compactedUpToSeq;
        if (
          compacted.length > 0 &&
          (compacted !== session.summary ||
            newWatermark > session.compactedUpToSeq)
        ) {
          session = this.#store.updateSession(sessionId, {
            summary: compacted,
            compactedUpToSeq: newWatermark
          });
        }
      }
    }

    return this.#assembleSnapshot(session, allMessages, maxRecent, maxTokens);
  }

  /**
   * Asynchronous context preparation used by the Orchestrator before planning.
   * When compaction thresholds (message count or token trigger) are exceeded,
   * invokes the LLM semantic summarizer (with structured fallback) and persists
   * the updated summary + watermark to SQLite.
   */
  async prepareContext(
    sessionId: string,
    options: {
      maxRecentMessages?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      summarizer?: ContextSummarizer;
    } = {}
  ): Promise<SessionContextSnapshot | null> {
    const session = this.#store.getSession(sessionId);
    if (!session) return null;

    const maxRecent = Math.max(
      1,
      options.maxRecentMessages ?? this.#recentWindow
    );
    const maxTokens = this.#resolveBudgetTokens(options);
    const allMessages = this.#store.listSessionMessages(sessionId);
    const uncompacted = this.#uncompactedMessages(session, allMessages);
    const rawTokens = this.#rawContextTokens(session, uncompacted);

    const needsAutoCompact =
      uncompacted.length > this.#compactionThreshold ||
      (uncompacted.length > maxRecent &&
        rawTokens > this.#compactionTriggerTokens);

    if (needsAutoCompact) {
      await this.compactSession(sessionId, {
        force: false,
        keepRecent: maxRecent,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.summarizer ? { summarizer: options.summarizer } : {})
      });
    }

    const refreshed = this.#store.getSession(sessionId);
    if (!refreshed) return null;
    const latestMessages = this.#store.listSessionMessages(sessionId);
    return this.#assembleSnapshot(refreshed, latestMessages, maxRecent, maxTokens);
  }

  /**
   * Compacts older turns of a session into a semantic summary using the
   * configured LLM summarizer (falling back cleanly to structured compaction).
   * Supports manual `/compact [focus]` with `force: true`.
   */
  async compactSession(
    sessionId: string,
    options: SessionCompactionOptions = {}
  ): Promise<SessionCompactionResult> {
    const existing = this.#inFlightCompactions.get(sessionId);
    if (existing) {
      return existing;
    }
    const run = this.#compactSessionImpl(sessionId, options);
    const wrapped = run.finally(() => {
      if (this.#inFlightCompactions.get(sessionId) === wrapped) {
        this.#inFlightCompactions.delete(sessionId);
      }
    });
    this.#inFlightCompactions.set(sessionId, wrapped);
    return wrapped;
  }

  async #compactSessionImpl(
    sessionId: string,
    options: SessionCompactionOptions = {}
  ): Promise<SessionCompactionResult> {
    const session = this.#store.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const allMessages = this.#store.listSessionMessages(sessionId);
    const uncompacted = this.#uncompactedMessages(session, allMessages);
    const tokensBefore = this.#rawContextTokens(session, uncompacted);

    const defaultKeepRecent = options.force
      ? Math.min(4, Math.max(2, Math.floor(uncompacted.length / 3)))
      : this.#recentWindow;
    const keepRecent = Math.max(0, options.keepRecent ?? defaultKeepRecent);

    const toCompact =
      uncompacted.length > keepRecent
        ? uncompacted.slice(0, uncompacted.length - keepRecent)
        : options.force && uncompacted.length > 0
          ? uncompacted
          : [];

    if (toCompact.length === 0) {
      const usage = this.#computeUsage(session, allMessages);
      return {
        sessionId,
        strategy: "noop",
        compactedCount: 0,
        retainedCount: uncompacted.length,
        tokensBefore,
        tokensAfter: tokensBefore,
        savedTokens: 0,
        summary: session.summary ?? "",
        usage
      };
    }

    const summarizer = options.summarizer ?? this.#summarizer;
    let strategy: "llm" | "fallback" = "fallback";
    let nextSummary = "";

    if (summarizer) {
      try {
        const candidate = (
          await summarizer({
            existingSummary: session.summary,
            messages: toCompact,
            cwd: session.cwd,
            maxSummaryTokens: this.#maxSummaryTokens,
            ...(options.focus ? { focus: options.focus } : {}),
            ...(options.signal ? { signal: options.signal } : {})
          })
        ).trim();
        if (candidate.length > 0) {
          nextSummary =
            estimateTokens(candidate) > this.#maxSummaryTokens
              ? truncateByTokens(candidate, this.#maxSummaryTokens)
              : candidate;
          strategy = "llm";
        }
      } catch {
        // Fall through to deterministic structured summary when LLM call fails.
      }
    }

    if (nextSummary.length === 0) {
      nextSummary = buildFallbackSemanticSummary(
        session.summary,
        toCompact,
        this.#maxSummaryTokens
      );
      strategy = "fallback";
    }

    const newWatermark = toCompact.at(-1)?.seq ?? session.compactedUpToSeq;
    const latestSession = this.#store.getSession(sessionId) ?? session;
    const updatedSession =
      latestSession.compactedUpToSeq > newWatermark
        ? latestSession
        : this.#store.updateSession(sessionId, {
            summary: nextSummary,
            compactedUpToSeq: Math.max(latestSession.compactedUpToSeq, newWatermark)
          });

    const latestMessages = this.#store.listSessionMessages(sessionId);
    const retainedAfter = this.#uncompactedMessages(updatedSession, latestMessages);
    const tokensAfter = this.#rawContextTokens(updatedSession, retainedAfter);
    const usage = this.#computeUsage(updatedSession, latestMessages);

    return {
      sessionId,
      strategy,
      compactedCount: toCompact.length,
      retainedCount: retainedAfter.length,
      tokensBefore,
      tokensAfter,
      savedTokens: Math.max(0, tokensBefore - tokensAfter),
      summary: nextSummary,
      usage
    };
  }

  recordEvent(sessionId: string, event: OrchestratorEvent): void {
    switch (event.type) {
      case "run.started": {
        this.#store.appendSessionMessage({
          sessionId,
          runId: event.runId,
          kind: "user",
          content: event.goal
        });
        return;
      }
      case "run.finished": {
        const trimmed = event.summary.trim();
        if (trimmed.length > 0) {
          this.#store.appendSessionMessage({
            sessionId,
            runId: event.runId,
            kind: "planner",
            content: trimmed
          });
        }
        return;
      }
      case "run.error": {
        if (event.message.trim().length > 0) {
          this.#store.appendSessionMessage({
            sessionId,
            runId: event.runId,
            kind: "error",
            content: event.message.trim()
          });
        }
        return;
      }
      default:
        return;
    }
  }

  #resolveBudgetTokens(options: {
    maxChars?: number;
    maxTokens?: number;
  }): number {
    if (options.maxTokens !== undefined) {
      return Math.max(200, options.maxTokens);
    }
    if (options.maxChars !== undefined) {
      return Math.max(200, Math.floor(options.maxChars / 3.5));
    }
    return this.#contextBudgetTokens;
  }

  #uncompactedMessages(
    session: StoredSession,
    allMessages: readonly StoredSessionMessage[]
  ): StoredSessionMessage[] {
    return allMessages.filter(
      (message) =>
        message.seq > session.compactedUpToSeq &&
        (message.kind === "user" ||
          message.kind === "planner" ||
          message.kind === "error")
    );
  }

  #rawContextTokens(
    session: StoredSession,
    uncompacted: readonly StoredSessionMessage[]
  ): number {
    const summaryTokens = session.summary ? estimateTokens(session.summary) : 0;
    const recentTokens = uncompacted.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0
    );
    return summaryTokens + recentTokens;
  }

  #computeUsage(
    session: StoredSession,
    allMessages: readonly StoredSessionMessage[],
    options: { maxRecentMessages?: number; maxTokens?: number } = {}
  ): SessionContextUsage {
    const budgetTokens = this.#resolveBudgetTokens(options);
    const uncompacted = this.#uncompactedMessages(session, allMessages);
    const summaryTokens = session.summary ? estimateTokens(session.summary) : 0;
    const recentTokens = uncompacted.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0
    );
    const totalTokens = summaryTokens + recentTokens;
    const utilizationPct = Math.min(
      100,
      Math.round((totalTokens / Math.max(1, budgetTokens)) * 100)
    );
    const compactedMessages = allMessages.filter(
      (message) => message.seq <= session.compactedUpToSeq
    ).length;

    return {
      totalMessages: allMessages.length,
      compactedMessages,
      recentMessages: uncompacted.length,
      summaryTokens,
      recentTokens,
      totalTokens,
      budgetTokens,
      utilizationPct,
      needsCompaction:
        uncompacted.length > this.#compactionThreshold ||
        totalTokens > this.#compactionTriggerTokens
    };
  }

  #assembleSnapshot(
    session: StoredSession,
    allMessages: readonly StoredSessionMessage[],
    maxRecent: number,
    maxTokens: number
  ): SessionContextSnapshot {
    const recentSlice = this.#uncompactedMessages(session, allMessages).slice(
      -maxRecent
    );

    const boundedRecent: StoredSessionMessage[] = [];
    let usedTokens = session.summary ? estimateTokens(session.summary) : 0;
    for (let index = recentSlice.length - 1; index >= 0; index -= 1) {
      const message = recentSlice[index]!;
      const distanceFromLatest = recentSlice.length - 1 - index;
      // Preserve the latest 2 turns verbatim (only trimming extreme dumps);
      // compress older historical code/tool payloads more tightly.
      const preparedContent =
        distanceFromLatest < 2
          ? compressHistoricalContent(message.content, {
              maxCodeLines: 20,
              maxCodeChars: 1_200,
              maxToolChars: 900
            })
          : compressHistoricalContent(message.content, {
              maxCodeLines: 8,
              maxCodeChars: 420,
              maxToolChars: 360,
              maxTokens: 240
            });
      const prepared: StoredSessionMessage =
        preparedContent === message.content
          ? message
          : { ...message, content: preparedContent };
      const cost = estimateMessageTokens(prepared);
      if (boundedRecent.length > 0 && usedTokens + cost > maxTokens) break;
      boundedRecent.unshift(prepared);
      usedTokens += cost;
    }

    const summaryTokens = session.summary ? estimateTokens(session.summary) : 0;
    const recentTokens = Math.max(0, usedTokens - summaryTokens);
    const totalTokens = summaryTokens + recentTokens;
    const compactedMessages = allMessages.filter(
      (message) => message.seq <= session.compactedUpToSeq
    ).length;

    return {
      session,
      summary: session.summary,
      recentMessages: boundedRecent,
      usage: {
        totalMessages: allMessages.length,
        compactedMessages,
        recentMessages: boundedRecent.length,
        summaryTokens,
        recentTokens,
        totalTokens,
        budgetTokens: maxTokens,
        utilizationPct: Math.min(
          100,
          Math.round((totalTokens / Math.max(1, maxTokens)) * 100)
        ),
        needsCompaction: (() => {
          const uncompacted = this.#uncompactedMessages(session, allMessages);
          const rawTokens = this.#rawContextTokens(session, uncompacted);
          return (
            uncompacted.length > this.#compactionThreshold ||
            rawTokens > this.#compactionTriggerTokens
          );
        })()
      }
    };
  }
}

/**
 * Formats rolling semantic summary + recent messages for injection into
 * Planner prompts, automatically compressing verbose code blocks and tool logs
 * in older messages while preserving structure and readability.
 */
export function formatSessionContextForPrompt(input: {
  conversationSummary?: string | undefined;
  recentMessages?: readonly StoredSessionMessage[] | undefined;
}): string {
  const sections: string[] = [];
  if (input.conversationSummary && input.conversationSummary.trim().length > 0) {
    sections.push(
      `Earlier session summary:\n${input.conversationSummary.trim()}`
    );
  }
  const messages = input.recentMessages ?? [];
  if (messages.length > 0) {
    const lines = messages.map((message, index) => {
      const speaker =
        message.kind === "user"
          ? "User"
          : message.kind === "planner"
            ? "Planner"
            : message.kind === "worker"
              ? `Worker(${message.taskId ?? "task"})`
              : message.kind === "error"
                ? "Error"
                : "System";
      const isRecent = index >= messages.length - 2;
      const compacted = compressHistoricalContent(message.content, {
        maxCodeLines: isRecent ? 16 : 8,
        maxCodeChars: isRecent ? 900 : 420,
        maxToolChars: isRecent ? 700 : 360,
        maxTokens: isRecent ? 420 : 220
      });
      return `- ${speaker}: ${compacted}`;
    });
    sections.push(`Recent session conversation:\n${lines.join("\n")}`);
  }
  return sections.join("\n\n");
}

function deriveSessionTitle(raw?: string): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "Untitled session";
  return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned;
}

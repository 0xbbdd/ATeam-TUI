import { resolve } from "node:path";
import type { OrchestratorEvent } from "../protocol/events.js";
import type {
  AppendSessionMessageInput,
  SqliteRunStore,
  StoredRun,
  StoredSession,
  StoredSessionMessage
} from "../storage/store.js";

export interface SessionManagerOptions {
  /** Number of recent messages retained verbatim in prompt context. */
  recentMessageWindow?: number;
  /** Threshold at which older messages are rolled into session.summary. */
  compactionThreshold?: number;
  /** Maximum characters stored in the rolling summary. */
  maxSummaryChars?: number;
}

export interface SessionContextSnapshot {
  readonly session: StoredSession;
  readonly summary: string | null;
  readonly recentMessages: readonly StoredSessionMessage[];
}

export interface SessionDetail {
  readonly session: StoredSession;
  readonly messages: readonly StoredSessionMessage[];
  readonly runs: readonly StoredRun[];
}

const DEFAULT_RECENT_WINDOW = 12;
const DEFAULT_COMPACTION_THRESHOLD = 24;
const DEFAULT_MAX_SUMMARY_CHARS = 2_400;
const DEFAULT_CONTEXT_MAX_CHARS = 6_000;

/**
 * Manages multi-turn conversation sessions backed by SQLite so session history
 * survives restarts and harness switches.
 */
export class SessionManager {
  readonly #store: SqliteRunStore;
  readonly #recentWindow: number;
  readonly #compactionThreshold: number;
  readonly #maxSummaryChars: number;

  constructor(store: SqliteRunStore, options: SessionManagerOptions = {}) {
    this.#store = store;
    this.#recentWindow = Math.max(2, options.recentMessageWindow ?? DEFAULT_RECENT_WINDOW);
    this.#compactionThreshold = Math.max(
      this.#recentWindow + 4,
      options.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD
    );
    this.#maxSummaryChars = Math.max(
      400,
      options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS
    );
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
   * Builds bounded conversation context (rolling summary + recent messages) for
   * the planner. Compacts older turns into session.summary when the transcript
   * grows beyond the configured threshold.
   */
  buildContext(
    sessionId: string,
    options: { maxRecentMessages?: number; maxChars?: number } = {}
  ): SessionContextSnapshot | null {
    let session = this.#store.getSession(sessionId);
    if (!session) return null;

    const maxRecent = Math.max(1, options.maxRecentMessages ?? this.#recentWindow);
    const maxChars = Math.max(500, options.maxChars ?? DEFAULT_CONTEXT_MAX_CHARS);
    const allMessages = this.#store.listSessionMessages(sessionId);

    if (allMessages.length > this.#compactionThreshold) {
      const older = allMessages.slice(0, Math.max(0, allMessages.length - maxRecent));
      const compacted = buildRollingSummary(older, this.#maxSummaryChars);
      if (compacted.length > 0 && compacted !== session.summary) {
        session = this.#store.updateSession(sessionId, { summary: compacted });
      }
    }

    const recentSlice = allMessages
      .filter((message) => message.kind === "user" || message.kind === "planner" || message.kind === "error")
      .slice(-maxRecent);

    const boundedRecent: StoredSessionMessage[] = [];
    let usedChars = session.summary?.length ?? 0;
    for (let index = recentSlice.length - 1; index >= 0; index -= 1) {
      const message = recentSlice[index]!;
      const cost = message.content.length + 24;
      if (boundedRecent.length > 0 && usedChars + cost > maxChars) break;
      boundedRecent.unshift(message);
      usedChars += cost;
    }

    return {
      session,
      summary: session.summary,
      recentMessages: boundedRecent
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
      case "task.finished": {
        const text = formatWorkerMessage(event.result.status, event.result.summary);
        if (text.length > 0) {
          this.#store.appendSessionMessage({
            sessionId,
            runId: event.runId,
            kind: "worker",
            taskId: event.taskId,
            content: text
          });
        }
        return;
      }
      case "review.finished": {
        this.#store.appendSessionMessage({
          sessionId,
          runId: event.runId,
          kind: "system",
          taskId: event.taskId,
          content: `Reviewer ${event.approved ? "approved" : "requested changes"} ${event.taskId}: ${event.summary}`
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
}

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
    const lines = messages.map((message) => {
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
      const snippet =
        message.content.length > 600
          ? `${message.content.slice(0, 597)}...`
          : message.content;
      return `- ${speaker}: ${snippet.replace(/\s+/g, " ").trim()}`;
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

function buildRollingSummary(
  messages: readonly StoredSessionMessage[],
  maxChars: number
): string {
  const bullets: string[] = [];
  for (const message of messages) {
    if (message.kind !== "user" && message.kind !== "planner") continue;
    const label = message.kind === "user" ? "User" : "Planner";
    const text = message.content.replace(/\s+/g, " ").trim();
    if (text.length === 0) continue;
    const clipped = text.length > 160 ? `${text.slice(0, 157)}...` : text;
    bullets.push(`- ${label}: ${clipped}`);
  }
  const combined = bullets.join("\n");
  if (combined.length <= maxChars) return combined;
  return `...\n${combined.slice(combined.length - maxChars + 4)}`;
}

function formatWorkerMessage(status: string, summary: string): string {
  const trimmed = summary.trim();
  return trimmed.length > 0 ? `[${status}] ${trimmed}` : `[${status}]`;
}

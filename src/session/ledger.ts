import type {
  LedgerEntryKind,
  LedgerEntryStatus,
  SaveLedgerEntryInput,
  SqliteRunStore,
  StoredLedgerEntry
} from "../storage/store.js";
import { estimateTokens } from "./compaction.js";

export const MAX_LEDGER_TOKENS = 500;

export interface FormatLedgerOptions {
  readonly maxTokens?: number;
  readonly now?: Date;
}

/**
 * Persistent, compaction-independent working-state ledger for one session.
 * Mirrors MiniMax Code's Constraint Ledger (<= 500 tokens): active user
 * constraints, mid-turn corrections, and open questions survive compaction
 * untouched and are injected automatically into Planner, Worker, and Reviewer.
 */
export class ConstraintLedger {
  readonly #store: SqliteRunStore;

  constructor(store: SqliteRunStore) {
    this.#store = store;
  }

  add(input: SaveLedgerEntryInput): StoredLedgerEntry {
    return this.#store.saveLedgerEntry(input);
  }

  recordConstraint(
    sessionId: string,
    content: string,
    options: {
      source?: string;
      expiresAt?: string | null;
      supersedesId?: string | null;
    } = {}
  ): StoredLedgerEntry {
    return this.#store.saveLedgerEntry({
      sessionId,
      kind: "constraint",
      content,
      ...(options.source ? { source: options.source } : {}),
      ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
      ...(options.supersedesId ? { supersedesId: options.supersedesId } : {})
    });
  }

  recordCorrection(
    sessionId: string,
    content: string,
    source = "steer"
  ): StoredLedgerEntry {
    return this.#store.saveLedgerEntry({
      sessionId,
      kind: "correction",
      content,
      source
    });
  }

  recordOpenQuestion(
    sessionId: string,
    content: string,
    source = "planner"
  ): StoredLedgerEntry {
    return this.#store.saveLedgerEntry({
      sessionId,
      kind: "open_question",
      content,
      source
    });
  }

  close(entryId: string, reason = "resolved"): StoredLedgerEntry | null {
    return this.#store.closeLedgerEntry(entryId, reason);
  }

  list(
    sessionId: string,
    options: { status?: LedgerEntryStatus; kind?: LedgerEntryKind } = {}
  ): StoredLedgerEntry[] {
    return this.#store.listLedgerEntries(sessionId, options);
  }

  listActive(sessionId: string, now = new Date()): StoredLedgerEntry[] {
    const nowMs = now.getTime();
    return this.#store
      .listLedgerEntries(sessionId, { status: "active" })
      .filter((entry) => {
        if (!entry.expiresAt) return true;
        const expMs = Date.parse(entry.expiresAt);
        return Number.isNaN(expMs) || expMs > nowMs;
      });
  }

  formatForPrompt(sessionId: string, options: FormatLedgerOptions = {}): string {
    const active = this.listActive(sessionId, options.now);
    return formatLedgerEntriesForPrompt(active, options.maxTokens ?? MAX_LEDGER_TOKENS);
  }
}

export function formatLedgerEntriesForPrompt(
  entries: readonly StoredLedgerEntry[],
  maxTokens = MAX_LEDGER_TOKENS
): string {
  if (entries.length === 0) return "";
  const header =
    "Active session constraint ledger (authoritative across compaction; obey strictly):";
  let usedTokens = estimateTokens(header);
  const lines: string[] = [header];

  // Prioritize corrections > constraints > open questions, newest first within each group.
  const priority: Record<LedgerEntryKind, number> = {
    correction: 0,
    constraint: 1,
    open_question: 2
  };
  const ordered = [...entries].sort((a, b) => {
    const pDiff = priority[a.kind] - priority[b.kind];
    if (pDiff !== 0) return pDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  let omitted = 0;
  for (const entry of ordered) {
    const tag =
      entry.kind === "correction"
        ? "CORRECTION"
        : entry.kind === "constraint"
          ? "CONSTRAINT"
          : "OPEN";
    const cleaned = entry.content.replace(/\s+/g, " ").trim();
    if (cleaned.length === 0) continue;
    const line = `- [${tag}] (${entry.id.slice(0, 10)}) ${cleaned}`;
    const lineTokens = estimateTokens(line) + 1;
    if (usedTokens + lineTokens > maxTokens) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    usedTokens += lineTokens;
  }

  if (lines.length === 1) return "";
  if (omitted > 0) {
    lines.push(`- (... ${omitted} older ledger entries omitted due to ${maxTokens}-token cap)`);
  }
  return lines.join("\n");
}

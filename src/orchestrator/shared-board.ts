export type BoardClaimStatus = "active" | "completed" | "withdrawn";

export type BoardNoteKind =
  | "discovery"
  | "convention"
  | "test_result"
  | "plan"
  | "warning";

export type BoardNoteStatus = "active" | "superseded" | "deleted";

export interface BoardClaim {
  readonly id: string;
  readonly ownerTaskId: string;
  readonly scope: string;
  readonly summary: string;
  readonly files: readonly string[];
  readonly status: BoardClaimStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly withdrawReason?: string;
}

export interface BoardClaimOverlap {
  readonly claimId: string;
  readonly ownerTaskId: string;
  readonly scope: string;
  readonly overlappingFiles: readonly string[];
}

export interface BoardNote {
  readonly id: string;
  readonly authorTaskId: string;
  readonly kind: BoardNoteKind;
  readonly topic: string;
  readonly content: string;
  readonly status: BoardNoteStatus;
  readonly supersedesId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PostClaimInput {
  readonly id?: string;
  readonly ownerTaskId: string;
  readonly scope: string;
  readonly summary: string;
  readonly files?: readonly string[];
}

export interface UpdateClaimInput {
  readonly id: string;
  readonly callerTaskId: string;
  readonly scope?: string;
  readonly summary?: string;
  readonly files?: readonly string[];
  readonly ownerTaskId?: string;
  readonly status?: BoardClaimStatus;
}

export interface WithdrawClaimInput {
  readonly id: string;
  readonly callerTaskId: string;
  readonly reason?: string;
  readonly status?: "withdrawn" | "completed";
}

export interface PostNoteInput {
  readonly id?: string;
  readonly authorTaskId: string;
  readonly kind: BoardNoteKind;
  readonly topic: string;
  readonly content: string;
  readonly supersedesId?: string;
}

export interface BoardQueryInput {
  readonly query?: string;
  readonly kinds?: readonly ("claim" | BoardNoteKind)[];
  readonly includeWithdrawn?: boolean;
  readonly maxChars?: number;
}

export interface BoardQueryResult {
  readonly claims: readonly BoardClaim[];
  readonly notes: readonly BoardNote[];
  readonly truncated: boolean;
  readonly totalActiveClaims: number;
  readonly totalActiveNotes: number;
}

export interface SharedBoardSnapshot {
  readonly activeClaims: readonly BoardClaim[];
  readonly withdrawnClaimCount: number;
  readonly activeNotes: readonly BoardNote[];
  readonly supersededNoteCount: number;
}

export interface SharedBoardOptions {
  readonly now?: () => Date;
  readonly maxActiveClaims?: number;
  readonly maxActiveNotes?: number;
  readonly onChange?: (snapshot: SharedBoardSnapshot) => void;
}

const DEFAULT_MAX_QUERY_CHARS = 6_000;
const DEFAULT_MAX_ACTIVE_CLAIMS = 256;
const DEFAULT_MAX_ACTIVE_NOTES = 512;

function normalizeFilePath(path: string): string {
  return path.trim().replace(/^\.\//, "").replace(/\\/g, "/");
}

function dedupeFiles(files?: readonly string[]): string[] {
  if (!files) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of files) {
    const cleaned = normalizeFilePath(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function tokenizeQuery(query?: string): string[] {
  if (!query) return [];
  const matches = query.toLowerCase().match(/[\p{L}\p{N}_./-]+/gu);
  if (!matches) return [];
  return matches.filter((tok) => tok.length >= 2 || /[^\x00-\x7f]/.test(tok));
}

function matchesTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const lower = haystack.toLowerCase();
  return tokens.some((tok) => lower.includes(tok));
}

/**
 * Mutable, pull-based Shared Claim & Discovery Board inspired by SMAT's
 * Team Context Management.
 *
 * Unlike append-only context logs (where stale task assignments stay searchable
 * and trigger merge conflicts), workers can narrow, hand off, or withdraw claims
 * and supersede outdated notes in place so active queries never return stale claims.
 */
export class SharedBoard {
  readonly #claims = new Map<string, BoardClaim>();
  readonly #notes = new Map<string, BoardNote>();
  readonly #listeners = new Set<(snapshot: SharedBoardSnapshot) => void>();
  readonly #now: () => Date;
  readonly #maxActiveClaims: number;
  readonly #maxActiveNotes: number;
  #claimSeq = 0;
  #noteSeq = 0;

  constructor(options: SharedBoardOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#maxActiveClaims = options.maxActiveClaims ?? DEFAULT_MAX_ACTIVE_CLAIMS;
    this.#maxActiveNotes = options.maxActiveNotes ?? DEFAULT_MAX_ACTIVE_NOTES;
    if (options.onChange) {
      this.#listeners.add(options.onChange);
    }
  }

  subscribe(listener: (snapshot: SharedBoardSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emitChange(): void {
    if (this.#listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of this.#listeners) {
      try {
        listener(snap);
      } catch {
        // Board observer failures must never interrupt tool calls.
      }
    }
  }

  claim(input: PostClaimInput): {
    claim: BoardClaim;
    overlaps: BoardClaimOverlap[];
  } {
    const scope = input.scope.trim();
    const summary = input.summary.trim();
    const ownerTaskId = input.ownerTaskId.trim();
    if (!ownerTaskId || !scope || !summary) {
      throw new Error("board_claim requires non-empty ownerTaskId, scope, and summary.");
    }

    const activeCount = this.#countActiveClaims();
    if (activeCount >= this.#maxActiveClaims) {
      throw new Error(`Maximum active claims limit (${this.#maxActiveClaims}) reached.`);
    }

    const files = dedupeFiles(input.files);
    const id = input.id?.trim() || `claim-${++this.#claimSeq}`;
    const ts = this.#now().toISOString();

    const overlaps: BoardClaimOverlap[] = [];
    for (const existing of this.#claims.values()) {
      if (existing.status !== "active" || existing.id === id) continue;
      if (existing.ownerTaskId === ownerTaskId) continue;
      const existingFileSet = new Set(existing.files);
      const overlappingFiles = files.filter((f) => existingFileSet.has(f));
      const scopeCollision =
        existing.scope.toLowerCase() === scope.toLowerCase();
      if (overlappingFiles.length > 0 || scopeCollision) {
        overlaps.push({
          claimId: existing.id,
          ownerTaskId: existing.ownerTaskId,
          scope: existing.scope,
          overlappingFiles
        });
      }
    }

    const record: BoardClaim = {
      id,
      ownerTaskId,
      scope,
      summary,
      files,
      status: "active",
      createdAt: ts,
      updatedAt: ts
    };
    this.#claims.set(id, record);
    this.#emitChange();
    return { claim: record, overlaps };
  }

  updateClaim(input: UpdateClaimInput): BoardClaim {
    const existing = this.#claims.get(input.id);
    if (!existing) {
      throw new Error(`Claim "${input.id}" not found.`);
    }
    const ts = this.#now().toISOString();
    const next: BoardClaim = {
      ...existing,
      ...(input.scope !== undefined && input.scope.trim()
        ? { scope: input.scope.trim() }
        : {}),
      ...(input.summary !== undefined && input.summary.trim()
        ? { summary: input.summary.trim() }
        : {}),
      ...(input.files !== undefined ? { files: dedupeFiles(input.files) } : {}),
      ...(input.ownerTaskId !== undefined && input.ownerTaskId.trim()
        ? { ownerTaskId: input.ownerTaskId.trim() }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      updatedAt: ts
    };
    this.#claims.set(existing.id, next);
    this.#emitChange();
    return next;
  }

  withdrawClaim(input: WithdrawClaimInput): BoardClaim {
    const existing = this.#claims.get(input.id);
    if (!existing) {
      throw new Error(`Claim "${input.id}" not found.`);
    }
    const ts = this.#now().toISOString();
    const next: BoardClaim = {
      ...existing,
      status: input.status ?? "withdrawn",
      updatedAt: ts,
      ...(input.reason?.trim() ? { withdrawReason: input.reason.trim() } : {})
    };
    this.#claims.set(existing.id, next);
    this.#emitChange();
    return next;
  }

  withdrawAllByOwner(
    ownerTaskId: string,
    status: "withdrawn" | "completed" = "withdrawn",
    reason?: string
  ): number {
    let count = 0;
    const ts = this.#now().toISOString();
    for (const [id, claim] of this.#claims.entries()) {
      if (claim.ownerTaskId === ownerTaskId && claim.status === "active") {
        this.#claims.set(id, {
          ...claim,
          status,
          updatedAt: ts,
          ...(reason ? { withdrawReason: reason } : {})
        });
        count += 1;
      }
    }
    if (count > 0) this.#emitChange();
    return count;
  }

  postNote(input: PostNoteInput): BoardNote {
    const topic = input.topic.trim();
    const content = input.content.trim();
    const authorTaskId = input.authorTaskId.trim();
    if (!authorTaskId || !topic || !content) {
      throw new Error("board_post_note requires non-empty authorTaskId, topic, and content.");
    }

    const id = input.id?.trim() || `note-${++this.#noteSeq}`;
    const supersedesActive =
      Boolean(
        input.supersedesId &&
          this.#notes.get(input.supersedesId)?.status === "active"
      ) || this.#notes.get(id)?.status === "active";

    if (!supersedesActive && this.#countActiveNotes() >= this.#maxActiveNotes) {
      throw new Error(`Maximum active notes limit (${this.#maxActiveNotes}) reached.`);
    }

    const ts = this.#now().toISOString();
    if (input.supersedesId) {
      const prior = this.#notes.get(input.supersedesId);
      if (prior && prior.status === "active") {
        this.#notes.set(prior.id, {
          ...prior,
          status: "superseded",
          updatedAt: ts
        });
      }
    }

    const note: BoardNote = {
      id,
      authorTaskId,
      kind: input.kind,
      topic,
      content,
      status: "active",
      ...(input.supersedesId ? { supersedesId: input.supersedesId } : {}),
      createdAt: ts,
      updatedAt: ts
    };
    this.#notes.set(id, note);
    this.#emitChange();
    return note;
  }

  deleteNote(id: string): boolean {
    const existing = this.#notes.get(id);
    if (!existing || existing.status === "deleted") return false;
    this.#notes.set(id, {
      ...existing,
      status: "deleted",
      updatedAt: this.#now().toISOString()
    });
    this.#emitChange();
    return true;
  }

  query(input: BoardQueryInput = {}): BoardQueryResult {
    const tokens = tokenizeQuery(input.query);
    const includeWithdrawn = input.includeWithdrawn ?? false;
    const maxChars = Math.max(200, input.maxChars ?? DEFAULT_MAX_QUERY_CHARS);
    const kindFilter = input.kinds ? new Set(input.kinds) : null;

    const wantClaims = !kindFilter || kindFilter.has("claim");
    const claims: BoardClaim[] = [];
    const notes: BoardNote[] = [];
    let usedChars = 0;
    let truncated = false;

    if (wantClaims) {
      const allClaims = [...this.#claims.values()].reverse();
      for (const claim of allClaims) {
        if (!includeWithdrawn && claim.status !== "active") continue;
        const haystack = `${claim.id} ${claim.ownerTaskId} ${claim.scope} ${claim.summary} ${claim.files.join(" ")}`;
        if (!matchesTokens(haystack, tokens)) continue;
        const size = JSON.stringify(claim).length;
        if (usedChars + size > maxChars && claims.length > 0) {
          truncated = true;
          break;
        }
        claims.push(claim);
        usedChars += size;
      }
    }

    const allNotes = [...this.#notes.values()].reverse();
    for (const note of allNotes) {
      if (!includeWithdrawn && note.status !== "active") continue;
      if (kindFilter && !kindFilter.has(note.kind)) continue;
      const haystack = `${note.id} ${note.authorTaskId} ${note.kind} ${note.topic} ${note.content}`;
      if (!matchesTokens(haystack, tokens)) continue;
      const size = JSON.stringify(note).length;
      if (usedChars + size > maxChars && (notes.length > 0 || claims.length > 0)) {
        truncated = true;
        break;
      }
      notes.push(note);
      usedChars += size;
    }

    return {
      claims,
      notes,
      truncated,
      totalActiveClaims: this.#countActiveClaims(),
      totalActiveNotes: this.#countActiveNotes()
    };
  }

  getSnapshot(): SharedBoardSnapshot {
    const activeClaims: BoardClaim[] = [];
    let withdrawnClaimCount = 0;
    for (const claim of this.#claims.values()) {
      if (claim.status === "active") activeClaims.push(claim);
      else withdrawnClaimCount += 1;
    }

    const activeNotes: BoardNote[] = [];
    let supersededNoteCount = 0;
    for (const note of this.#notes.values()) {
      if (note.status === "active") activeNotes.push(note);
      else supersededNoteCount += 1;
    }

    return {
      activeClaims,
      withdrawnClaimCount,
      activeNotes,
      supersededNoteCount
    };
  }

  #countActiveClaims(): number {
    let count = 0;
    for (const claim of this.#claims.values()) {
      if (claim.status === "active") count += 1;
    }
    return count;
  }

  #countActiveNotes(): number {
    let count = 0;
    for (const note of this.#notes.values()) {
      if (note.status === "active") count += 1;
    }
    return count;
  }
}

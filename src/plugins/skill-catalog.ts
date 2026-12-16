import { estimateTokens } from "../session/compaction.js";
import type { SkillContribution } from "./types.js";

export interface SkillUsageEntry {
  readonly skillId: string;
  readonly usedAtMs: number;
}

export interface SkillCatalogOptions {
  /** Max estimated tokens for full skill descriptions. Remaining skills cost 1 name line. */
  readonly maxTokens?: number;
  /** Half-life in days for usage decay ranking. Default: 30 days. */
  readonly halfLifeDays?: number;
}

export interface FrozenSkillCatalog {
  readonly text: string;
  readonly fullCount: number;
  readonly nameOnlyCount: number;
  readonly estimatedTokens: number;
}

const DEFAULT_SKILL_BUDGET_TOKENS = 2_400;
const DEFAULT_HALF_LIFE_DAYS = 30;
const MS_PER_DAY = 86_400_000;

/**
 * Parses a SKILL.md document (YAML frontmatter + markdown body) into a
 * SkillContribution compatible with ATeam's plugin registry.
 */
export function parseSkillMarkdown(
  raw: string,
  options: { id?: string; sourcePath?: string } = {}
): SkillContribution {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  let name = options.id ?? "unnamed-skill";
  let description = "";
  let tags: string[] = [];
  let body = normalized;

  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fmMatch) {
    const fm = fmMatch[1] ?? "";
    body = (fmMatch[2] ?? "").trim();
    for (const line of fm.split("\n")) {
      const colonIdx = line.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val.length > 0) name = val;
      if (key === "description") description = val;
      if (key === "tags") {
        tags = val
          .replace(/^\[|\]$/g, "")
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
      }
    }
  }

  if (description.length === 0) {
    const firstLine = body
      .split("\n")
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0);
    description = firstLine ? firstLine.slice(0, 140) : name;
  }

  const id =
    options.id ??
    `skill:${name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`;

  return {
    kind: "skill",
    id,
    name,
    description,
    instructions: body,
    ...(tags.length > 0 ? { tags } : {}),
    ...(options.sourcePath ? { sourcePath: options.sourcePath } : {})
  };
}

/**
 * Manages a token-budgeted, 30-day usage-decayed, WindowFreeze-compatible
 * `<available_skills>` catalog (MiniMax Code Sections 3.4 & 5.2).
 */
export class SkillCatalogManager {
  readonly #maxTokens: number;
  readonly #halfLifeDays: number;
  readonly #usageLog: SkillUsageEntry[] = [];
  #skills = new Map<string, SkillContribution>();
  #frozen: FrozenSkillCatalog | null = null;
  #pendingNotices: string[] = [];

  constructor(options: SkillCatalogOptions = {}) {
    this.#maxTokens = Math.max(200, options.maxTokens ?? DEFAULT_SKILL_BUDGET_TOKENS);
    this.#halfLifeDays = Math.max(1, options.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS);
  }

  syncSkills(skills: readonly SkillContribution[]): void {
    const next = new Map<string, SkillContribution>();
    for (const skill of skills) {
      next.set(skill.id, skill);
    }
    if (this.#frozen) {
      const added: string[] = [];
      const removed: string[] = [];
      for (const [id, skill] of next) {
        if (!this.#skills.has(id)) added.push(skill.name);
      }
      for (const [id, skill] of this.#skills) {
        if (!next.has(id)) removed.push(skill.name);
      }
      if (added.length > 0) {
        this.#pendingNotices.push(
          `[Skill catalog notice] Installed skills: ${added.join(", ")}`
        );
      }
      if (removed.length > 0) {
        this.#pendingNotices.push(
          `[Skill catalog notice] Removed skills: ${removed.join(", ")}`
        );
      }
    }
    this.#skills = next;
  }

  recordUsage(skillId: string, nowMs = Date.now()): void {
    this.#usageLog.push({ skillId, usedAtMs: nowMs });
  }

  decayScore(skillId: string, nowMs = Date.now()): number {
    const lambda = Math.LN2 / this.#halfLifeDays;
    let total = 0;
    for (const entry of this.#usageLog) {
      if (entry.skillId !== skillId) continue;
      const ageDays = Math.max(0, (nowMs - entry.usedAtMs) / MS_PER_DAY);
      total += Math.exp(-lambda * ageDays);
    }
    return total;
  }

  getFrozenCatalog(nowMs = Date.now()): FrozenSkillCatalog {
    if (this.#frozen) return this.#frozen;
    const all = [...this.#skills.values()];
    if (all.length === 0) {
      this.#frozen = {
        text: "",
        fullCount: 0,
        nameOnlyCount: 0,
        estimatedTokens: 0
      };
      return this.#frozen;
    }

    const ranked = all
      .map((skill) => ({ skill, score: this.decayScore(skill.id, nowMs) }))
      .sort(
        (a, b) =>
          b.score - a.score || a.skill.name.localeCompare(b.skill.name)
      );

    const header = `<available_skills count="${ranked.length}">`;
    const footer = "</available_skills>";
    // Reserve name-only budget so EVERY installed skill always appears by name
    // (capping marginal holding cost h_c to 1 name token line).
    const nameOnlyReserve = ranked.reduce(
      (sum, item) => sum + estimateTokens(`- ${item.skill.name}\n`),
      estimateTokens(header) + estimateTokens(footer)
    );
    let descriptionBudget = Math.max(0, this.#maxTokens - nameOnlyReserve);

    const lines: string[] = [header];
    let fullCount = 0;
    let nameOnlyCount = 0;

    for (const { skill } of ranked) {
      const desc = skill.description.replace(/\s+/g, " ").trim();
      const extraCost = estimateTokens(`: ${desc}`);
      if (desc.length > 0 && extraCost <= descriptionBudget) {
        lines.push(`- ${skill.name}: ${desc}`);
        descriptionBudget -= extraCost;
        fullCount += 1;
      } else {
        lines.push(`- ${skill.name}`);
        nameOnlyCount += 1;
      }
    }
    lines.push(footer);
    const text = lines.join("\n");
    this.#frozen = {
      text,
      fullCount,
      nameOnlyCount,
      estimatedTokens: estimateTokens(text)
    };
    return this.#frozen;
  }

  consumeTrailingNotices(): string[] {
    if (this.#pendingNotices.length === 0) return [];
    const drained = [...this.#pendingNotices];
    this.#pendingNotices = [];
    return drained;
  }

  resetWindow(): void {
    this.#frozen = null;
    this.#pendingNotices = [];
  }
}

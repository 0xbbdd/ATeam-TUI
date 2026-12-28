import type { StoredSessionMessage } from "../storage/store.js";

export interface ContextSummarizerInput {
  readonly existingSummary: string | null;
  readonly messages: readonly StoredSessionMessage[];
  readonly cwd: string;
  readonly maxSummaryTokens: number;
  readonly focus?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type ContextSummarizer = (
  input: ContextSummarizerInput
) => Promise<string>;

export interface CompressContentOptions {
  readonly maxCodeLines?: number;
  readonly maxCodeChars?: number;
  readonly maxToolChars?: number;
  readonly maxTokens?: number;
}

export interface ContextBudgetBreakdown {
  readonly summaryTokens: number;
  readonly recentTokens: number;
  readonly totalTokens: number;
  readonly budgetTokens: number;
  readonly utilizationPct: number;
}

const DEFAULT_MAX_CODE_LINES = 12;
const DEFAULT_MAX_CODE_CHARS = 600;
const DEFAULT_MAX_TOOL_CHARS = 500;
const MESSAGE_FRAMING_TOKENS = 6;

const FENCED_BLOCK_PATTERN = /```([^\n`]*)\n([\s\S]*?)```/g;
const TOOL_XML_BLOCK_PATTERN =
  /<(tool_result|tool_output|function_response|observation)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const DIFF_BLOCK_PATTERN = /(^diff --git [^\n]+(?:\n(?!diff --git )[^\n]*)*)/gm;

/**
 * Estimates LLM token count with script- and code-aware heuristics:
 * - CJK ideographs / Kana / Hangul (~0.67 tokens/char)
 * - Astral symbols / emoji (~1.5 tokens/char)
 * - Code operators / JSON punctuation (~0.7 tokens/char)
 * - Latin prose / identifiers (~0.26 tokens/char, ~3.8 chars/token)
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkChars = 0;
  let astralChars = 0;
  let punctChars = 0;
  let proseChars = 0;

  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 0xffff) {
      astralChars += 1;
    } else if (
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1;
    } else if (
      (code >= 0x21 && code <= 0x2f) ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7e)
    ) {
      punctChars += 1;
    } else {
      proseChars += 1;
    }
  }

  const estimate =
    cjkChars * 0.67 +
    astralChars * 1.5 +
    punctChars * 0.7 +
    proseChars / 3.8;
  return Math.max(1, Math.ceil(estimate));
}

export function estimateMessageTokens(message: {
  readonly kind: string;
  readonly content: string;
  readonly taskId?: string | null;
}): number {
  const roleExtra = message.taskId ? 4 : 0;
  return MESSAGE_FRAMING_TOKENS + roleExtra + estimateTokens(message.content);
}

export function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return `${safe}`;
  return `${(safe / 1_000).toFixed(1)}k`;
}

/**
 * Compresses verbose fenced code blocks, large JSON/tool payloads, git diffs,
 * and long logs inside historical messages so context budgets prioritize
 * intent, file paths, decisions, and error signatures over raw dumps.
 */
export function compressHistoricalContent(
  raw: string,
  options: CompressContentOptions = {}
): string {
  const text = raw.trim();
  if (text.length === 0) return "";

  const maxCodeLines = Math.max(4, options.maxCodeLines ?? DEFAULT_MAX_CODE_LINES);
  const maxCodeChars = Math.max(120, options.maxCodeChars ?? DEFAULT_MAX_CODE_CHARS);
  const maxToolChars = Math.max(120, options.maxToolChars ?? DEFAULT_MAX_TOOL_CHARS);

  // 1. Compress XML-wrapped tool results/outputs if present.
  let compressed = text.replace(
    TOOL_XML_BLOCK_PATTERN,
    (full, tag: string, body: string) => {
      if (body.length <= maxToolChars) return full;
      return `<${tag}>${compressVerbosePayload(body, "tool output")}</${tag}>`;
    }
  );

  // 2. Compress long fenced code blocks (preserving language, head & tail).
  compressed = compressed.replace(
    FENCED_BLOCK_PATTERN,
    (full, langRaw: string, body: string) => {
      const lang = langRaw.trim();
      const lines = body.replace(/\r\n/g, "\n").split("\n");
      if (lines.at(-1) === "") lines.pop();
      const isJsonOrTool =
        lang.toLowerCase() === "json" ||
        lang.toLowerCase() === "jsonc" ||
        lang.toLowerCase() === "diff" ||
        lang.toLowerCase() === "log";
      const lineLimit = isJsonOrTool ? Math.min(maxCodeLines, 8) : maxCodeLines;
      const charLimit = isJsonOrTool ? Math.min(maxCodeChars, maxToolChars) : maxCodeChars;

      if (lines.length <= lineLimit && body.length <= charLimit) {
        return full;
      }

      if (lang.toLowerCase() === "json" || lang.toLowerCase() === "jsonc") {
        const jsonHint = summarizeJsonPayload(body);
        if (jsonHint) {
          return `\`\`\`${lang}\n${jsonHint}\n\`\`\``;
        }
      }

      const headCount = Math.min(4, Math.max(2, Math.floor(lineLimit / 3)));
      const tailCount = Math.min(3, Math.max(1, Math.floor(lineLimit / 4)));
      if (lines.length > headCount + tailCount + 1) {
        const omittedLines = lines.slice(headCount, lines.length - tailCount);
        const omittedTokens = estimateTokens(omittedLines.join("\n"));
        const head = lines.slice(0, headCount).join("\n");
        const tail = lines.slice(-tailCount).join("\n");
        const label = lang ? `${lang} block` : "code block";
        return `\`\`\`${lang}\n${head}\n// ... ${omittedLines.length} lines (~${omittedTokens} tokens) omitted from ${label} ...\n${tail}\n\`\`\``;
      }

      const truncated = truncateByTokens(body, Math.max(40, Math.floor(charLimit / 4)));
      return `\`\`\`${lang}\n${truncated}\n\`\`\``;
    }
  );

  // 3. Compress raw git diff blocks outside fences.
  compressed = compressed.replace(DIFF_BLOCK_PATTERN, (match) => {
    if (match.length <= maxToolChars) return match;
    const lines = match.split("\n");
    const files = lines
      .filter((line) => line.startsWith("diff --git "))
      .slice(0, 8);
    const omittedTokens = estimateTokens(match);
    return `${files.join("\n")}\n[... git diff compressed: ${lines.length} lines, ~${omittedTokens} tokens omitted ...]`;
  });

  // 4. Compress raw top-level JSON / tool log dumps outside fences.
  if (
    compressed.length > maxToolChars &&
    !compressed.includes("```") &&
    ((compressed.startsWith("{") && compressed.endsWith("}")) ||
      (compressed.startsWith("[") && compressed.endsWith("]")))
  ) {
    const jsonHint = summarizeJsonPayload(compressed);
    if (jsonHint) compressed = jsonHint;
  } else if (compressed.length > maxToolChars && looksLikeVerboseToolLog(compressed)) {
    compressed = compressVerbosePayload(compressed, "tool/command log");
  }

  // 5. Apply optional hard token cap for the entire message.
  if (options.maxTokens !== undefined && estimateTokens(compressed) > options.maxTokens) {
    compressed = truncateByTokens(compressed, options.maxTokens);
  }

  return compressed;
}

/**
 * Builds the LLM prompt used to semantically merge an existing rolling summary
 * with older conversation turns into a dense, structured session summary.
 */
export function buildCompactionPrompt(input: ContextSummarizerInput): string {
  const formattedTurns = input.messages
    .filter((m) => m.kind === "user" || m.kind === "planner" || m.kind === "error" || m.kind === "worker")
    .map((m) => {
      const speaker =
        m.kind === "user"
          ? "User"
          : m.kind === "planner"
            ? "Planner"
            : m.kind === "worker"
              ? `Worker(${m.taskId ?? "task"})`
              : "Error";
      const body = compressHistoricalContent(m.content, {
        maxCodeLines: 8,
        maxCodeChars: 360,
        maxToolChars: 320,
        maxTokens: 180
      });
      return `[${speaker}] ${body}`;
    })
    .join("\n\n");

  const focusSection = input.focus?.trim()
    ? [`Special focus requested by user: ${input.focus.trim()}`, ""]
    : [];

  return [
    "You are compacting earlier conversation history for an AI coding workbench (ATeam).",
    "Produce a concise, high-signal Markdown summary that preserves everything needed to continue the session accurately.",
    `Target length: strictly under ${input.maxSummaryTokens} tokens.`,
    "Rules:",
    "- Preserve the user's primary language (e.g. Chinese or English).",
    "- Keep concrete facts: user goals, architectural decisions, exact file paths, symbols, commands, test results, and unresolved issues.",
    "- Omit verbatim code dumps, raw tool logs, repetitive chatter, and superseded drafts.",
    "- Output ONLY the Markdown summary (no JSON wrapper, no preamble).",
    "",
    "Use this exact section layout (omit any empty section):",
    "### Goal & Context",
    "- ...",
    "### Decisions & Completed Work",
    "- ...",
    "### Key Files & Artifacts",
    "- ...",
    "### Open Issues & Next Steps",
    "- ...",
    "",
    ...focusSection,
    ...(input.existingSummary?.trim()
      ? ["Existing earlier summary to merge and update:", input.existingSummary.trim(), ""]
      : []),
    "Conversation turns to compact:",
    formattedTurns || "(no turns)"
  ].join("\n");
}

/**
 * Deterministic structured fallback summary used when no LLM summarizer is
 * attached or if the LLM compaction call fails. Compresses code/tool dumps
 * and groups key turns, referenced files, and errors cleanly.
 */
export function buildFallbackSemanticSummary(
  existingSummary: string | null,
  messages: readonly StoredSessionMessage[],
  maxSummaryTokens: number
): string {
  const goalBullets: string[] = [];
  const outcomeBullets: string[] = [];
  const errorBullets: string[] = [];
  const referencedFiles = new Set<string>();

  const filePattern =
    /(?:^|[\s`'"(])((?:src|tests|docs|examples|assets|scripts)\/[\w./-]+\.[a-z0-9]+|[\w.-]+\.(?:ts|tsx|js|jsx|mjs|json|ya?ml|md|py|go|rs|sh))/gi;

  for (const message of messages) {
    const compacted = compressHistoricalContent(message.content, {
      maxCodeLines: 4,
      maxCodeChars: 180,
      maxToolChars: 160,
      maxTokens: 60
    });
    for (const match of message.content.matchAll(filePattern)) {
      const file = match[1];
      if (file && referencedFiles.size < 16) referencedFiles.add(file);
    }
    const oneLine = compacted.replace(/\s+/g, " ").trim();
    if (oneLine.length === 0) continue;
    const clipped =
      oneLine.length > 180 ? `${oneLine.slice(0, 177)}...` : oneLine;

    if (message.kind === "user") {
      goalBullets.push(`- ${clipped}`);
    } else if (message.kind === "planner") {
      outcomeBullets.push(`- ${clipped}`);
    } else if (message.kind === "error") {
      errorBullets.push(`- ${clipped}`);
    }
  }

  const sections: string[] = [];
  if (existingSummary && existingSummary.trim().length > 0) {
    // Avoid recursively duplicating fallback headers if already present
    const stripped = existingSummary
      .trim()
      .replace(/^### Earlier Context\n/i, "");
    sections.push(`### Earlier Context\n${stripped}`);
  }
  if (goalBullets.length > 0) {
    sections.push(`### Goal & Context\n${goalBullets.slice(-8).join("\n")}`);
  }
  if (outcomeBullets.length > 0) {
    sections.push(
      `### Decisions & Completed Work\n${outcomeBullets.slice(-8).join("\n")}`
    );
  }
  if (referencedFiles.size > 0) {
    sections.push(
      `### Key Files & Artifacts\n- ${[...referencedFiles].join(", ")}`
    );
  }
  if (errorBullets.length > 0) {
    sections.push(`### Open Issues & Errors\n${errorBullets.slice(-4).join("\n")}`);
  }

  const combined = sections.join("\n\n").trim();
  if (combined.length === 0) return "";
  if (estimateTokens(combined) <= maxSummaryTokens) return combined;
  return truncateByTokens(combined, maxSummaryTokens);
}

/**
 * Truncates text to fit within `maxTokens`, retaining both the head (65%) and
 * tail (25%) with an explicit omission marker in the middle.
 */
export function truncateByTokens(text: string, maxTokens: number): string {
  const safeBudget = Math.max(16, maxTokens);
  const totalTokens = estimateTokens(text);
  if (totalTokens <= safeBudget) return text;

  const targetChars = Math.max(
    40,
    Math.floor((text.length * safeBudget) / Math.max(1, totalTokens)) - 36
  );
  if (targetChars <= 48) {
    const sliceLen = Math.max(1, Math.min(44, Math.floor(text.length * 0.7)));
    return `${text.slice(0, sliceLen)}...`;
  }
  const headLen = Math.floor(targetChars * 0.68);
  const tailLen = Math.max(12, targetChars - headLen);
  const omittedTokens = Math.max(
    1,
    estimateTokens(text.slice(headLen, text.length - tailLen))
  );
  return `${text.slice(0, headLen).trimEnd()}\n[... ~${omittedTokens} tokens omitted ...]\n${text.slice(text.length - tailLen).trimStart()}`;
}

function summarizeJsonPayload(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const tokens = estimateTokens(raw);
    if (Array.isArray(parsed)) {
      return `[JSON array: ${parsed.length} items, ~${tokens} tokens omitted]`;
    }
    if (typeof parsed === "object" && parsed !== null) {
      const keys = Object.keys(parsed as Record<string, unknown>);
      const keyPreview = keys.slice(0, 8).join(", ");
      const more = keys.length > 8 ? `, +${keys.length - 8} more` : "";
      return `{ /* JSON object (${keys.length} keys: ${keyPreview}${more}; ~${tokens} tokens omitted) */ }`;
    }
  } catch {
    // Not valid JSON; fall through to line-based compression.
  }
  return null;
}

function looksLikeVerboseToolLog(text: string): boolean {
  const lines = text.split("\n");
  if (lines.length >= 16) return true;
  return (
    /^\s*(?:at\s+[\w.$<>]+\s+\(|Traceback \(most recent call|\$\s+\w|Tool\s+(?:call|result|output):)/m.test(
      text
    ) && lines.length >= 8
  );
}

function compressVerbosePayload(body: string, label: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const totalTokens = estimateTokens(body);
  if (lines.length <= 7) {
    return truncateByTokens(body, 90);
  }
  const head = lines.slice(0, 3).join("\n");
  const tail = lines.slice(-3).join("\n");
  const omittedLines = lines.length - 6;
  const omittedTokens = estimateTokens(lines.slice(3, -3).join("\n"));
  return `${head}\n[... ${label} compressed: ${omittedLines} lines (~${omittedTokens}/${totalTokens} tokens) omitted ...]\n${tail}`;
}

import { randomUUID } from "node:crypto";

export type ScheduleKind = "timer" | "interval" | "cron";
export type ScheduleStatus = "active" | "paused" | "completed" | "cancelled";

export interface ScheduleJob {
  readonly id: string;
  readonly kind: ScheduleKind;
  readonly spec: string;
  readonly prompt: string;
  readonly durationMs?: number;
  readonly cronExpression?: string;
  readonly exactTiming: boolean;
  readonly isDaemon: boolean;
  readonly maxIterations: number | null;
  readonly runCount: number;
  readonly status: ScheduleStatus;
  readonly createdAt: string;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
}

export interface ScheduleSnapshot {
  readonly jobs: readonly ScheduleJob[];
  readonly activeCount: number;
  readonly nextJob: ScheduleJob | null;
}

export interface PersistedScheduleJob {
  readonly id: string;
  readonly kind: ScheduleKind;
  readonly spec: string;
  readonly prompt: string;
  readonly durationMs?: number;
  readonly cronExpression?: string;
  readonly exactTiming: boolean;
  readonly isDaemon: boolean;
  readonly maxIterations: number | null;
  readonly runCount: number;
  readonly status: ScheduleStatus;
  readonly createdAt: string;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
}

export interface SchedulePersistence {
  load(): PersistedScheduleJob[];
  save(jobs: readonly PersistedScheduleJob[]): void;
}

export interface CreateScheduleInput {
  readonly kind: ScheduleKind;
  readonly spec: string;
  readonly prompt: string;
  readonly durationMs?: number;
  readonly cronExpression?: string;
  readonly targetTimestampMs?: number;
  readonly exactTiming?: boolean;
  readonly isDaemon?: boolean;
  readonly maxIterations?: number | null;
}

export type ParsedScheduleCommand =
  | { readonly kind: "list" }
  | { readonly kind: "help" }
  | { readonly kind: "cancel"; readonly target: string }
  | { readonly kind: "pause"; readonly id: string }
  | { readonly kind: "resume"; readonly id: string }
  | { readonly kind: "run_now"; readonly id: string }
  | { readonly kind: "create"; readonly input: CreateScheduleInput }
  | { readonly kind: "error"; readonly message: string };

export interface ParsedCron {
  readonly expression: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

export interface ScheduleManagerOptions {
  readonly onTrigger: (job: ScheduleJob, iteration: number) => void;
  readonly now?: () => number;
  readonly setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
  readonly random?: () => number;
  readonly persistence?: SchedulePersistence;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const MIN_INTERVAL_MS = 1_000;
const MAX_CRON_JITTER_MS = 15_000;
const MAX_INTERVAL_JITTER_MS = 30_000;

const CRON_ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *"
};

export function parseDurationMs(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length === 0) return null;

  // Bare number defaults to seconds for convenience (e.g. "30" -> 30s).
  if (/^\d+$/.test(cleaned)) {
    const seconds = Number(cleaned);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : null;
  }

  const pattern = /(\d+(?:\.\d+)?)(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)/g;
  let totalMs = 0;
  let matchedLength = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(cleaned)) !== null) {
    if (match.index !== matchedLength) return null;
    matchedLength += match[0].length;
    const amount = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(amount) || amount <= 0 || !unit) return null;
    switch (unit) {
      case "ms":
        totalMs += amount;
        break;
      case "s":
      case "sec":
      case "secs":
        totalMs += amount * 1_000;
        break;
      case "m":
      case "min":
      case "mins":
        totalMs += amount * 60_000;
        break;
      case "h":
      case "hr":
      case "hrs":
        totalMs += amount * 3_600_000;
        break;
      case "d":
      case "day":
      case "days":
        totalMs += amount * 86_400_000;
        break;
      default:
        return null;
    }
  }
  if (matchedLength !== cleaned.length || totalMs <= 0) return null;
  return Math.round(totalMs);
}

export function formatDurationShort(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  if (clamped < 1_000) return `${clamped}ms`;
  const totalSec = Math.round(clamped / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const minutes = Math.floor((totalSec % 3_600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 && days === 0 && hours === 0) parts.push(`${seconds}s`);
  return parts.join(" ") || "0s";
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  label: string,
  normalizeSevenToZero = false
): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  if (trimmed.length === 0) {
    throw new Error(`Empty cron ${label} field.`);
  }
  const values = new Set<number>();
  const wildcard = trimmed === "*";

  const addValue = (rawVal: number): void => {
    const val = normalizeSevenToZero && rawVal === 7 ? 0 : rawVal;
    if (!Number.isInteger(rawVal) || rawVal < min || rawVal > max) {
      throw new Error(
        `Cron ${label} value "${rawVal}" is out of range (${min}-${max}).`
      );
    }
    values.add(val);
  };

  for (const segment of trimmed.split(",")) {
    const part = segment.trim();
    if (part.length === 0) {
      throw new Error(`Invalid cron ${label} segment in "${field}".`);
    }
    const [rangePart = "", stepPart, extra] = part.split("/");
    if (extra !== undefined) {
      throw new Error(`Invalid cron ${label} step syntax "${part}".`);
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron ${label} step "${stepPart}".`);
      }
      step = Number(stepPart);
      if (step <= 0) {
        throw new Error(`Cron ${label} step must be >= 1.`);
      }
    }

    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) {
        addValue(v);
      }
      continue;
    }

    if (rangePart.includes("-")) {
      const [startRaw = "", endRaw = "", rangeExtra] = rangePart.split("-");
      if (
        rangeExtra !== undefined ||
        !/^\d+$/.test(startRaw) ||
        !/^\d+$/.test(endRaw)
      ) {
        throw new Error(`Invalid cron ${label} range "${rangePart}".`);
      }
      const start = Number(startRaw);
      const end = Number(endRaw);
      if (start < min || end > max || start > end) {
        throw new Error(
          `Invalid cron ${label} range "${rangePart}" (allowed ${min}-${max}).`
        );
      }
      for (let v = start; v <= end; v += step) {
        addValue(v);
      }
      continue;
    }

    if (!/^\d+$/.test(rangePart)) {
      throw new Error(`Invalid cron ${label} value "${rangePart}".`);
    }
    const single = Number(rangePart);
    if (stepPart !== undefined) {
      if (single < min || single > max) {
        throw new Error(
          `Cron ${label} value "${single}" is out of range (${min}-${max}).`
        );
      }
      for (let v = single; v <= max; v += step) {
        addValue(v);
      }
    } else {
      addValue(single);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${label} field "${field}" matched no values.`);
  }
  return { values, wildcard };
}

export function parseCronExpression(raw: string): ParsedCron {
  const trimmed = raw.trim();
  const normalized = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${raw}". Expected 5 fields: minute hour day-of-month month day-of-week.`
    );
  }
  const [minF = "", hourF = "", domF = "", monthF = "", dowF = ""] = fields;
  const minutes = parseCronField(minF, 0, 59, "minute");
  const hours = parseCronField(hourF, 0, 23, "hour");
  const daysOfMonth = parseCronField(domF, 1, 31, "day-of-month");
  const months = parseCronField(monthF, 1, 12, "month");
  const daysOfWeek = parseCronField(dowF, 0, 7, "day-of-week", true);
  return {
    expression: normalized,
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domWildcard: daysOfMonth.wildcard,
    dowWildcard: daysOfWeek.wildcard
  };
}

export function nextCronTime(parsed: ParsedCron, afterMs: number): number {
  const candidate = new Date(afterMs);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  // Search up to 4 years ahead (covers leap years like Feb 29).
  const maxIterations = 4 * 366 * 24 * 60;
  for (let i = 0; i < maxIterations; i += 1) {
    const month = candidate.getMonth() + 1;
    if (!parsed.months.has(month)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = candidate.getDate();
    const dow = candidate.getDay();
    const domMatch = parsed.daysOfMonth.has(dom);
    const dowMatch = parsed.daysOfWeek.has(dow);
    const dayMatches =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? dowMatch
          : parsed.dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatches) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    const hour = candidate.getHours();
    if (!parsed.hours.has(hour)) {
      candidate.setHours(hour + 1, 0, 0, 0);
      continue;
    }

    const minute = candidate.getMinutes();
    if (!parsed.minutes.has(minute)) {
      candidate.setMinutes(minute + 1, 0, 0);
      continue;
    }

    return candidate.getTime();
  }

  throw new Error(
    `Could not find a next run time within 4 years for cron "${parsed.expression}".`
  );
}

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function parseOptionalFlags(tokens: readonly string[]): {
  maxIterations: number | null;
  exactTiming: boolean;
  isDaemon: boolean;
  rest: string[];
  error?: string;
} {
  let maxIterations: number | null = null;
  let exactTiming = false;
  let isDaemon = false;
  const rest: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--exact") {
      exactTiming = true;
      continue;
    }
    if (token === "--daemon") {
      isDaemon = true;
      continue;
    }
    if (token === "--max" || token === "--max-iterations") {
      const value = tokens[i + 1];
      if (!value || !/^\d+$/.test(value) || Number(value) < 1) {
        return {
          maxIterations,
          exactTiming,
          isDaemon,
          rest,
          error: `Invalid ${token} value "${value ?? ""}". Expected a positive integer.`
        };
      }
      maxIterations = Number(value);
      i += 1;
      continue;
    }
    if (token.startsWith("--max=")) {
      const value = token.slice("--max=".length);
      if (!/^\d+$/.test(value) || Number(value) < 1) {
        return {
          maxIterations,
          exactTiming,
          isDaemon,
          rest,
          error: `Invalid --max value "${value}". Expected a positive integer.`
        };
      }
      maxIterations = Number(value);
      continue;
    }
    rest.push(...tokens.slice(i));
    break;
  }

  return { maxIterations, exactTiming, isDaemon, rest };
}

function parseClockTarget(clock: string, nowMs: number): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  const target = new Date(nowMs);
  target.setHours(hours, minutes, 0, 0);
  if (target.getTime() <= nowMs) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

export function parseScheduleCommand(
  rawArgs: string,
  nowMs: number = Date.now()
): ParsedScheduleCommand {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) return { kind: "list" };

  const tokens = tokenizeArgs(trimmed);
  const first = (tokens[0] ?? "").toLowerCase();

  if (first === "list" || first === "ls" || first === "status") {
    return { kind: "list" };
  }
  if (first === "help" || first === "-h" || first === "--help") {
    return { kind: "help" };
  }
  if (first === "clear") {
    return { kind: "cancel", target: "all" };
  }
  if (first === "cancel" || first === "rm" || first === "delete" || first === "stop") {
    const target = tokens[1]?.trim();
    if (!target) {
      return {
        kind: "error",
        message: "Usage: /schedule cancel <id|all>"
      };
    }
    return { kind: "cancel", target };
  }
  if (first === "pause") {
    const id = tokens[1]?.trim();
    if (!id) return { kind: "error", message: "Usage: /schedule pause <id>" };
    return { kind: "pause", id };
  }
  if (first === "resume") {
    const id = tokens[1]?.trim();
    if (!id) return { kind: "error", message: "Usage: /schedule resume <id>" };
    return { kind: "resume", id };
  }
  if (first === "run" || first === "trigger") {
    const id = tokens[1]?.trim();
    if (!id) return { kind: "error", message: "Usage: /schedule run <id>" };
    return { kind: "run_now", id };
  }

  // One-shot timer: /schedule in <duration> [--daemon] <prompt>
  if (first === "in" || first === "after") {
    const durationRaw = tokens[1];
    if (!durationRaw) {
      return {
        kind: "error",
        message: "Usage: /schedule in <duration> <prompt>  (e.g. /schedule in 5m check build)"
      };
    }
    const durationMs = parseDurationMs(durationRaw);
    if (durationMs === null) {
      return {
        kind: "error",
        message: `Invalid duration "${durationRaw}". Examples: 30s, 5m, 1h30m.`
      };
    }
    const parsed = parseOptionalFlags(tokens.slice(2));
    if (parsed.error) return { kind: "error", message: parsed.error };
    const prompt = parsed.rest.join(" ").trim();
    if (prompt.length === 0) {
      return {
        kind: "error",
        message: "Missing prompt. Usage: /schedule in <duration> <prompt>"
      };
    }
    return {
      kind: "create",
      input: {
        kind: "timer",
        spec: `in ${formatDurationShort(durationMs)}`,
        prompt,
        durationMs,
        exactTiming: true,
        isDaemon: parsed.isDaemon,
        maxIterations: 1
      }
    };
  }

  // One-shot clock timer: /schedule at <HH:MM> [--daemon] <prompt>
  if (first === "at") {
    const clockRaw = tokens[1];
    if (!clockRaw) {
      return {
        kind: "error",
        message: "Usage: /schedule at <HH:MM> <prompt>  (e.g. /schedule at 14:30 run tests)"
      };
    }
    const targetTimestampMs = parseClockTarget(clockRaw, nowMs);
    if (targetTimestampMs === null) {
      return {
        kind: "error",
        message: `Invalid clock time "${clockRaw}". Expected 24-hour HH:MM (e.g. 09:30, 18:00).`
      };
    }
    const parsed = parseOptionalFlags(tokens.slice(2));
    if (parsed.error) return { kind: "error", message: parsed.error };
    const prompt = parsed.rest.join(" ").trim();
    if (prompt.length === 0) {
      return {
        kind: "error",
        message: "Missing prompt. Usage: /schedule at <HH:MM> <prompt>"
      };
    }
    return {
      kind: "create",
      input: {
        kind: "timer",
        spec: `at ${clockRaw}`,
        prompt,
        targetTimestampMs,
        durationMs: Math.max(1_000, targetTimestampMs - nowMs),
        exactTiming: true,
        isDaemon: parsed.isDaemon,
        maxIterations: 1
      }
    };
  }

  // Recurring interval: /schedule every <duration> [--max N] [--exact] [--daemon] <prompt>
  if (first === "every") {
    const durationRaw = tokens[1];
    if (!durationRaw) {
      return {
        kind: "error",
        message:
          "Usage: /schedule every <duration> [--max N] [--exact] [--daemon] <prompt>"
      };
    }
    const durationMs = parseDurationMs(durationRaw);
    if (durationMs === null || durationMs < MIN_INTERVAL_MS) {
      return {
        kind: "error",
        message: `Invalid interval "${durationRaw}". Must be at least 1s (e.g. 30s, 5m, 1h).`
      };
    }
    const parsed = parseOptionalFlags(tokens.slice(2));
    if (parsed.error) return { kind: "error", message: parsed.error };
    const prompt = parsed.rest.join(" ").trim();
    if (prompt.length === 0) {
      return {
        kind: "error",
        message: "Missing prompt. Usage: /schedule every <duration> <prompt>"
      };
    }
    return {
      kind: "create",
      input: {
        kind: "interval",
        spec: `every ${formatDurationShort(durationMs)}`,
        prompt,
        durationMs,
        exactTiming: parsed.exactTiming,
        isDaemon: parsed.isDaemon,
        maxIterations: parsed.maxIterations
      }
    };
  }

  // Recurring cron: /schedule cron "<5-field>" [--max N] [--exact] [--daemon] <prompt>
  // OR /schedule cron <f1> <f2> <f3> <f4> <f5> [--max N] <prompt>
  if (first === "cron") {
    return parseCronScheduleTokens(tokens.slice(1));
  }

  // Shorthand cron alias: /schedule @hourly <prompt>
  if (CRON_ALIASES[first] !== undefined) {
    return parseCronScheduleTokens(tokens);
  }

  // Shorthand quoted 5-field cron: /schedule "*/5 * * * *" <prompt>
  if ((tokens[0] ?? "").trim().split(/\s+/).length === 5) {
    return parseCronScheduleTokens(tokens);
  }

  // Shorthand unquoted 5-field cron: /schedule */5 * * * * <prompt>
  if (tokens.length >= 6) {
    const maybeCron = tokens.slice(0, 5).join(" ");
    try {
      parseCronExpression(maybeCron);
      return parseCronScheduleTokens([maybeCron, ...tokens.slice(5)]);
    } catch {
      // Fall through to duration shorthand check.
    }
  }

  // Shorthand one-shot duration: /schedule 5m <prompt>
  const bareDuration = parseDurationMs(tokens[0] ?? "");
  if (bareDuration !== null && tokens.length >= 2) {
    const parsed = parseOptionalFlags(tokens.slice(1));
    if (parsed.error) return { kind: "error", message: parsed.error };
    const prompt = parsed.rest.join(" ").trim();
    if (prompt.length > 0) {
      return {
        kind: "create",
        input: {
          kind: "timer",
          spec: `in ${formatDurationShort(bareDuration)}`,
          prompt,
          durationMs: bareDuration,
          exactTiming: true,
          isDaemon: parsed.isDaemon,
          maxIterations: 1
        }
      };
    }
  }

  return {
    kind: "error",
    message:
      'Could not parse schedule. Try: /schedule in 5m <prompt>, /schedule every 10m <prompt>, /schedule cron "*/5 * * * *" <prompt>, or /schedule help'
  };
}

function parseCronScheduleTokens(tokens: readonly string[]): ParsedScheduleCommand {
  if (tokens.length === 0) {
    return {
      kind: "error",
      message: 'Usage: /schedule cron "*/5 * * * *" [--max N] [--exact] [--daemon] <prompt>'
    };
  }

  let expr = "";
  let restStart = 1;
  const firstToken = tokens[0] ?? "";
  if (
    CRON_ALIASES[firstToken.toLowerCase()] !== undefined ||
    firstToken.trim().split(/\s+/).length === 5
  ) {
    expr = firstToken.trim();
    restStart = 1;
  } else if (tokens.length >= 5) {
    expr = tokens.slice(0, 5).join(" ");
    restStart = 5;
  } else {
    return {
      kind: "error",
      message: `Invalid cron expression "${tokens.join(" ")}". Expected 5 fields (e.g. "*/5 * * * *").`
    };
  }

  let parsedCron: ParsedCron;
  try {
    parsedCron = parseCronExpression(expr);
  } catch (error: unknown) {
    return {
      kind: "error",
      message: error instanceof Error ? error.message : String(error)
    };
  }

  const flags = parseOptionalFlags(tokens.slice(restStart));
  if (flags.error) return { kind: "error", message: flags.error };
  const prompt = flags.rest.join(" ").trim();
  if (prompt.length === 0) {
    return {
      kind: "error",
      message: 'Missing prompt. Usage: /schedule cron "*/5 * * * *" <prompt>'
    };
  }

  return {
    kind: "create",
    input: {
      kind: "cron",
      spec: `cron ${parsedCron.expression}`,
      prompt,
      cronExpression: parsedCron.expression,
      exactTiming: flags.exactTiming,
      isDaemon: flags.isDaemon,
      maxIterations: flags.maxIterations
    }
  };
}

interface InternalJob {
  job: ScheduleJob;
  parsedCron?: ParsedCron;
  timerHandle?: ReturnType<typeof setTimeout> | undefined;
}

export class ScheduleManager {
  readonly #onTrigger: (job: ScheduleJob, iteration: number) => void;
  readonly #now: () => number;
  readonly #setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  readonly #random: () => number;
  readonly #persistence?: SchedulePersistence;
  readonly #jobs = new Map<string, InternalJob>();
  readonly #listeners = new Set<() => void>();
  #sequence = 0;
  #disposed = false;
  #snapshot: ScheduleSnapshot = { jobs: [], activeCount: 0, nextJob: null };

  constructor(options: ScheduleManagerOptions) {
    this.#onTrigger = options.onTrigger;
    this.#now = options.now ?? (() => Date.now());
    this.#setTimeout = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimeout = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
    this.#random = options.random ?? (() => Math.random());
    if (options.persistence) {
      this.#persistence = options.persistence;
      this.#restorePersistedJobs();
    }
    this.#rebuildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): ScheduleSnapshot => this.#snapshot;

  add(input: CreateScheduleInput): ScheduleJob {
    const nowMs = this.#now();
    const id = this.#nextId();
    const parsedCron =
      input.kind === "cron" && input.cronExpression
        ? parseCronExpression(input.cronExpression)
        : undefined;

    const exactTiming = input.exactTiming ?? input.kind === "timer";
    const nextRunAt = this.#computeNextRunAt(
      input.kind,
      nowMs,
      exactTiming,
      input.durationMs,
      parsedCron,
      input.targetTimestampMs
    );

    const job: ScheduleJob = {
      id,
      kind: input.kind,
      spec: input.spec,
      prompt: input.prompt,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(parsedCron ? { cronExpression: parsedCron.expression } : {}),
      exactTiming,
      isDaemon: input.isDaemon ?? false,
      maxIterations: input.kind === "timer" ? 1 : (input.maxIterations ?? null),
      runCount: 0,
      status: "active",
      createdAt: new Date(nowMs).toISOString(),
      nextRunAt,
      lastRunAt: null
    };

    const internal: InternalJob = {
      job,
      ...(parsedCron ? { parsedCron } : {})
    };
    this.#jobs.set(id, internal);
    this.#armTimer(internal);
    this.#persistDaemonJobs();
    this.#emitChange();
    return internal.job;
  }

  pause(id: string): ScheduleJob | null {
    const internal = this.#jobs.get(id);
    if (!internal || internal.job.status !== "active") return null;
    this.#clearJobTimer(internal);
    internal.job = {
      ...internal.job,
      status: "paused",
      nextRunAt: null
    };
    this.#persistDaemonJobs();
    this.#emitChange();
    return internal.job;
  }

  resume(id: string): ScheduleJob | null {
    const internal = this.#jobs.get(id);
    if (!internal || internal.job.status !== "paused") return null;
    const nowMs = this.#now();
    const nextRunAt = this.#computeNextRunAt(
      internal.job.kind,
      nowMs,
      internal.job.exactTiming,
      internal.job.durationMs,
      internal.parsedCron
    );
    internal.job = {
      ...internal.job,
      status: "active",
      nextRunAt
    };
    this.#armTimer(internal);
    this.#persistDaemonJobs();
    this.#emitChange();
    return internal.job;
  }

  cancel(idOrAll: string): ScheduleJob[] {
    if (idOrAll.toLowerCase() === "all") {
      const cancelled: ScheduleJob[] = [];
      for (const internal of this.#jobs.values()) {
        if (
          internal.job.status === "active" ||
          internal.job.status === "paused"
        ) {
          this.#clearJobTimer(internal);
          internal.job = {
            ...internal.job,
            status: "cancelled",
            nextRunAt: null
          };
          cancelled.push(internal.job);
        }
      }
      if (cancelled.length > 0) {
        this.#persistDaemonJobs();
        this.#emitChange();
      }
      return cancelled;
    }

    const internal = this.#jobs.get(idOrAll);
    if (
      !internal ||
      (internal.job.status !== "active" && internal.job.status !== "paused")
    ) {
      return [];
    }
    this.#clearJobTimer(internal);
    internal.job = {
      ...internal.job,
      status: "cancelled",
      nextRunAt: null
    };
    this.#persistDaemonJobs();
    this.#emitChange();
    return [internal.job];
  }

  triggerNow(id: string): ScheduleJob | null {
    const internal = this.#jobs.get(id);
    if (
      !internal ||
      internal.job.status === "cancelled" ||
      internal.job.status === "completed"
    ) {
      return null;
    }
    this.#fire(internal, true);
    return internal.job;
  }

  dispose(): void {
    this.#disposed = true;
    for (const internal of this.#jobs.values()) {
      this.#clearJobTimer(internal);
    }
    this.#listeners.clear();
  }

  #nextId(): string {
    let candidate = `sch-${++this.#sequence}`;
    while (this.#jobs.has(candidate)) {
      candidate = `sch-${++this.#sequence}`;
    }
    return candidate;
  }

  #computeNextRunAt(
    kind: ScheduleKind,
    nowMs: number,
    exactTiming: boolean,
    durationMs?: number,
    parsedCron?: ParsedCron,
    targetTimestampMs?: number
  ): number {
    if (kind === "timer") {
      if (targetTimestampMs !== undefined && targetTimestampMs > nowMs) {
        return targetTimestampMs;
      }
      return nowMs + Math.max(100, durationMs ?? 1_000);
    }
    if (kind === "interval") {
      const baseMs = Math.max(MIN_INTERVAL_MS, durationMs ?? 60_000);
      const jitterMs = exactTiming
        ? 0
        : Math.floor(
            this.#random() * Math.min(MAX_INTERVAL_JITTER_MS, Math.floor(baseMs * 0.1))
          );
      return nowMs + baseMs + jitterMs;
    }
    if (!parsedCron) {
      throw new Error("Cron schedule is missing parsed cron expression.");
    }
    const baseNext = nextCronTime(parsedCron, nowMs);
    const jitterMs = exactTiming
      ? 0
      : Math.floor(this.#random() * MAX_CRON_JITTER_MS);
    return baseNext + jitterMs;
  }

  #armTimer(internal: InternalJob): void {
    this.#clearJobTimer(internal);
    if (this.#disposed || internal.job.status !== "active" || internal.job.nextRunAt === null) {
      return;
    }
    const remainingMs = Math.max(0, internal.job.nextRunAt - this.#now());
    const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
    const handle = this.#setTimeout(() => {
      internal.timerHandle = undefined;
      if (this.#disposed || internal.job.status !== "active") return;
      if (internal.job.nextRunAt !== null && this.#now() + 25 < internal.job.nextRunAt) {
        this.#armTimer(internal);
        return;
      }
      this.#fire(internal, false);
    }, delayMs);
    if (typeof handle === "object" && handle !== null && "unref" in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    internal.timerHandle = handle;
  }

  #fire(internal: InternalJob, manual: boolean): void {
    const nowMs = this.#now();
    const nextRunCount = internal.job.runCount + 1;
    const reachedLimit =
      internal.job.kind === "timer" ||
      (internal.job.maxIterations !== null &&
        nextRunCount >= internal.job.maxIterations);

    if (reachedLimit) {
      this.#clearJobTimer(internal);
      internal.job = {
        ...internal.job,
        runCount: nextRunCount,
        lastRunAt: nowMs,
        status: "completed",
        nextRunAt: null
      };
    } else if (internal.job.status === "active") {
      const nextRunAt = this.#computeNextRunAt(
        internal.job.kind,
        nowMs,
        internal.job.exactTiming,
        internal.job.durationMs,
        internal.parsedCron
      );
      internal.job = {
        ...internal.job,
        runCount: nextRunCount,
        lastRunAt: nowMs,
        nextRunAt
      };
      this.#armTimer(internal);
    } else if (manual) {
      internal.job = {
        ...internal.job,
        runCount: nextRunCount,
        lastRunAt: nowMs
      };
    }

    const firedSnapshot = internal.job;
    this.#persistDaemonJobs();
    this.#emitChange();
    this.#onTrigger(firedSnapshot, nextRunCount);
  }

  #clearJobTimer(internal: InternalJob): void {
    if (internal.timerHandle !== undefined) {
      this.#clearTimeout(internal.timerHandle);
      internal.timerHandle = undefined;
    }
  }

  #restorePersistedJobs(): void {
    if (!this.#persistence) return;
    let stored: PersistedScheduleJob[];
    try {
      stored = this.#persistence.load();
    } catch {
      return;
    }
    const nowMs = this.#now();
    for (const item of stored) {
      if (!item || !item.isDaemon) continue;
      if (item.status !== "active" && item.status !== "paused") continue;
      const match = /^sch-(\d+)$/.exec(item.id);
      if (match) {
        this.#sequence = Math.max(this.#sequence, Number(match[1]));
      }
      let parsedCron: ParsedCron | undefined;
      if (item.kind === "cron") {
        if (!item.cronExpression) continue;
        try {
          parsedCron = parseCronExpression(item.cronExpression);
        } catch {
          continue;
        }
      }
      let nextRunAt = item.nextRunAt;
      if (item.status === "active") {
        if (nextRunAt === null || nextRunAt <= nowMs) {
          if (item.kind === "timer") {
            // Fire missed daemon one-shot shortly after startup.
            nextRunAt = nowMs + 1_000;
          } else {
            nextRunAt = this.#computeNextRunAt(
              item.kind,
              nowMs,
              item.exactTiming,
              item.durationMs,
              parsedCron
            );
          }
        }
      }
      const restoredJob: ScheduleJob = {
        ...item,
        id: item.id || `sch-${randomUUID().slice(0, 6)}`,
        nextRunAt
      };
      const internal: InternalJob = {
        job: restoredJob,
        ...(parsedCron ? { parsedCron } : {})
      };
      this.#jobs.set(restoredJob.id, internal);
      if (restoredJob.status === "active") {
        this.#armTimer(internal);
      }
    }
  }

  #persistDaemonJobs(): void {
    if (!this.#persistence) return;
    const daemons: PersistedScheduleJob[] = [];
    for (const internal of this.#jobs.values()) {
      if (
        internal.job.isDaemon &&
        (internal.job.status === "active" || internal.job.status === "paused")
      ) {
        daemons.push({ ...internal.job });
      }
    }
    try {
      this.#persistence.save(daemons);
    } catch {
      // Persistence errors must never break interactive scheduling.
    }
  }

  #rebuildSnapshot(): void {
    const jobs = [...this.#jobs.values()].map((item) => item.job);
    const active = jobs
      .filter((job) => job.status === "active" && job.nextRunAt !== null)
      .sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
    this.#snapshot = {
      jobs,
      activeCount: active.length,
      nextJob: active[0] ?? null
    };
  }

  #emitChange(): void {
    this.#rebuildSnapshot();
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export function formatScheduleListText(
  snapshot: ScheduleSnapshot,
  nowMs: number = Date.now()
): string {
  if (snapshot.jobs.length === 0) {
    return [
      "No schedules configured.",
      'Use /schedule in 5m <prompt>, /schedule every 10m <prompt>, or /schedule cron "*/5 * * * *" <prompt>.'
    ].join("\n");
  }

  const lines = [`Schedules (${snapshot.activeCount} active / ${snapshot.jobs.length} total):`];
  for (const job of snapshot.jobs) {
    const nextLabel =
      job.status === "active" && job.nextRunAt !== null
        ? `next in ${formatDurationShort(Math.max(0, job.nextRunAt - nowMs))}`
        : job.status;
    const countLabel =
      job.maxIterations !== null
        ? `${job.runCount}/${job.maxIterations}`
        : `${job.runCount} runs`;
    const flags = [
      ...(job.isDaemon ? ["daemon"] : []),
      ...(job.exactTiming && job.kind !== "timer" ? ["exact"] : [])
    ];
    const flagStr = flags.length > 0 ? ` [${flags.join(",")}]` : "";
    const preview = job.prompt.replace(/\s+/g, " ").trim().slice(0, 72);
    lines.push(
      `  ${job.id} · ${job.spec} · ${nextLabel} · ${countLabel}${flagStr} — ${preview}`
    );
  }
  lines.push("Manage: /schedule pause|resume|run|cancel <id> · /schedule cancel all");
  return lines.join("\n");
}

export function formatScheduleHelpText(): string {
  return [
    "Schedule commands (timers & cron):",
    "  /schedule in <duration> [--daemon] <prompt>                  One-shot timer (e.g. 30s, 5m, 1h30m)",
    "  /schedule at <HH:MM> [--daemon] <prompt>                     One-shot at local 24h clock time",
    "  /schedule every <duration> [--max N] [--exact] [--daemon] <p> Recurring interval",
    '  /schedule cron "<5-field>" [--max N] [--exact] [--daemon] <p> Recurring cron (e.g. "*/5 * * * *", @hourly)',
    "  /schedule [list]                                             List all schedules",
    "  /schedule pause|resume|run <id>                              Control an existing schedule",
    "  /schedule cancel <id|all>                                    Cancel one or all schedules"
  ].join("\n");
}

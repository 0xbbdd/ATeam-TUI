export type GoalStatus =
  | "running"
  | "pausing"
  | "paused"
  | "achieved"
  | "blocked"
  | "stopped"
  | "max_rounds";

export interface GoalVerifyResult {
  readonly exitCode: number;
  readonly output: string;
}

export type GoalVerifyRunner = (
  command: string,
  cwd: string,
  signal: AbortSignal
) => Promise<GoalVerifyResult>;

export interface GoalRoundRecord {
  readonly round: number;
  readonly runStatus: "completed" | "failed" | "cancelled";
  readonly summary: string;
  readonly marker: "ACHIEVED" | "CONTINUE" | "BLOCKED" | null;
  readonly notes?: string;
  readonly verifyResult?: GoalVerifyResult;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface GoalModeState {
  readonly id: string;
  readonly objective: string;
  readonly status: GoalStatus;
  readonly currentRound: number;
  readonly maxRounds: number;
  readonly verifyCommand?: string;
  readonly selfManage?: boolean;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly rounds: readonly GoalRoundRecord[];
  readonly lastNote?: string;
}

export type ParsedGoalCommand =
  | { readonly kind: "status" }
  | { readonly kind: "help" }
  | { readonly kind: "stop" }
  | { readonly kind: "pause" }
  | { readonly kind: "resume"; readonly extraRounds?: number; readonly maxRounds?: number }
  | {
      readonly kind: "start";
      readonly objective: string;
      readonly maxRounds: number;
      readonly verifyCommand?: string;
      readonly selfManage?: boolean;
    }
  | { readonly kind: "error"; readonly message: string };

export const DEFAULT_GOAL_MAX_ROUNDS = 8;
export const MAX_GOAL_ROUNDS_CAP = 50;

function tokenizeGoalArgs(input: string): string[] {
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

function parseRoundsNumber(raw: string | undefined, flag: string): number | string {
  if (!raw || !/^\d+$/.test(raw)) {
    return `Invalid ${flag} value "${raw ?? ""}". Expected an integer between 1 and ${MAX_GOAL_ROUNDS_CAP}.`;
  }
  const num = Number(raw);
  if (num < 1 || num > MAX_GOAL_ROUNDS_CAP) {
    return `${flag} must be between 1 and ${MAX_GOAL_ROUNDS_CAP} (got ${num}).`;
  }
  return num;
}

export function parseGoalCommand(rawArgs: string): ParsedGoalCommand {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) return { kind: "status" };

  const tokens = tokenizeGoalArgs(trimmed);
  const first = (tokens[0] ?? "").toLowerCase();

  if (first === "status") return { kind: "status" };
  if (first === "help" || first === "-h" || first === "--help") {
    return { kind: "help" };
  }
  if (first === "stop" || first === "cancel" || first === "abort") {
    return { kind: "stop" };
  }
  if (first === "pause") {
    return { kind: "pause" };
  }
  if (first === "resume" || first === "continue") {
    let maxRounds: number | undefined;
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token === "--max" || token === "--max-rounds") {
        const parsed = parseRoundsNumber(tokens[i + 1], token);
        if (typeof parsed === "string") return { kind: "error", message: parsed };
        maxRounds = parsed;
        i += 1;
        continue;
      }
      if (token.startsWith("--max=") || token.startsWith("--max-rounds=")) {
        const val = token.slice(token.indexOf("=") + 1);
        const parsed = parseRoundsNumber(val, "--max");
        if (typeof parsed === "string") return { kind: "error", message: parsed };
        maxRounds = parsed;
        continue;
      }
      return {
        kind: "error",
        message: `Unexpected option "${token}" for /goal resume. Usage: /goal resume [--max N]`
      };
    }
    return {
      kind: "resume",
      ...(maxRounds !== undefined ? { maxRounds } : {})
    };
  }

  let startIndex = first === "start" ? 1 : 0;
  let maxRounds = DEFAULT_GOAL_MAX_ROUNDS;
  let verifyCommand: string | undefined;
  let selfManage = false;
  const objectiveTokens: string[] = [];

  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--self-manage" || token === "--self-managing") {
      selfManage = true;
      continue;
    }
    if (token === "--max" || token === "--max-rounds") {
      const parsed = parseRoundsNumber(tokens[i + 1], token);
      if (typeof parsed === "string") return { kind: "error", message: parsed };
      maxRounds = parsed;
      i += 1;
      continue;
    }
    if (token.startsWith("--max=") || token.startsWith("--max-rounds=")) {
      const val = token.slice(token.indexOf("=") + 1);
      const parsed = parseRoundsNumber(val, "--max");
      if (typeof parsed === "string") return { kind: "error", message: parsed };
      maxRounds = parsed;
      continue;
    }
    if (token === "--verify") {
      const cmd = tokens[i + 1]?.trim();
      if (!cmd) {
        return {
          kind: "error",
          message: 'Missing command for --verify. Example: /goal --verify "pnpm check" fix all tests'
        };
      }
      verifyCommand = cmd;
      i += 1;
      continue;
    }
    if (token.startsWith("--verify=")) {
      const cmd = token.slice("--verify=".length).trim();
      if (!cmd) {
        return {
          kind: "error",
          message: 'Missing command for --verify. Example: /goal --verify="pnpm check" fix all tests'
        };
      }
      verifyCommand = cmd;
      continue;
    }
    objectiveTokens.push(...tokens.slice(i));
    break;
  }

  const objective = objectiveTokens.join(" ").trim();
  if (objective.length === 0) {
    return {
      kind: "error",
      message:
        'Missing goal objective. Usage: /goal [--max N] [--verify "<cmd>"] <objective>'
    };
  }

  return {
    kind: "start",
    objective,
    maxRounds,
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(selfManage ? { selfManage: true } : {})
  };
}

export function extractGoalMarkers(summary: string): {
  marker: "ACHIEVED" | "CONTINUE" | "BLOCKED" | null;
  notes?: string;
} {
  let marker: "ACHIEVED" | "CONTINUE" | "BLOCKED" | null = null;
  const statusRegex = /GOAL_STATUS\s*:\s*(ACHIEVED|CONTINUE|BLOCKED)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = statusRegex.exec(summary)) !== null) {
    const raw = match[1]?.toUpperCase();
    if (raw === "ACHIEVED" || raw === "CONTINUE" || raw === "BLOCKED") {
      marker = raw;
    }
  }

  let notes: string | undefined;
  const notesRegex = /GOAL_NOTES\s*:\s*([^\n]+)/gi;
  while ((match = notesRegex.exec(summary)) !== null) {
    const text = match[1]?.trim();
    if (text) notes = text;
  }

  return notes !== undefined ? { marker, notes } : { marker };
}

export function buildGoalRoundPrompt(
  goal: GoalModeState,
  round: number,
  previousRound?: GoalRoundRecord
): string {
  const verifySection = goal.verifyCommand
    ? [
        `Acceptance verification command: \`${goal.verifyCommand}\``,
        "You must ensure this verification command passes with exit code 0 before declaring the goal achieved."
      ]
    : [
        "Run all relevant tests, type checks, linters, or end-to-end checks before declaring the goal achieved."
      ];

  const protocolFooter = [
    "At the very end of your final summary, include these two exact machine-readable lines:",
    "GOAL_STATUS: ACHIEVED   (ONLY if the objective is 100% complete and verified)",
    "  or GOAL_STATUS: CONTINUE (if additional work, fixes, or verification rounds are still needed)",
    "  or GOAL_STATUS: BLOCKED  (ONLY if blocked by external human credentials/permissions you cannot resolve)",
    "GOAL_NOTES: <one-line status of what was verified or what remains>"
  ];

  if (round <= 1 || !previousRound) {
    return [
      `[AUTONOMOUS GOAL MODE — Round ${round}/${goal.maxRounds}]`,
      `Objective: ${goal.objective}`,
      "",
      "Operating instructions:",
      "- Be extra thorough: inspect the workspace deeply, plan cleanly, execute end-to-end, and check edge cases.",
      "- Do NOT stop at partial progress or unverified hypotheses.",
      ...verifySection.map((line) => `- ${line}`),
      "",
      ...protocolFooter
    ].join("\n");
  }

  const prevVerifyLines: string[] = [];
  if (previousRound.verifyResult) {
    const trimmedOut = previousRound.verifyResult.output.trim().slice(-2_400);
    prevVerifyLines.push(
      `Previous round verification (\`${goal.verifyCommand}\`) exited with code ${previousRound.verifyResult.exitCode}:`,
      trimmedOut.length > 0 ? trimmedOut : "(no output)"
    );
  }

  const prevSummaryTail = previousRound.summary.trim().slice(-1_200);

  return [
    `[AUTONOMOUS GOAL MODE — Continuation Round ${round}/${goal.maxRounds}]`,
    `Objective: ${goal.objective}`,
    "",
    `Round ${previousRound.round} outcome: runStatus=${previousRound.runStatus}, marker=${previousRound.marker ?? "NONE"}`,
    ...(previousRound.notes ? [`Previous notes: ${previousRound.notes}`] : []),
    ...(prevSummaryTail ? [`Previous summary:\n${prevSummaryTail}`] : []),
    ...(prevVerifyLines.length > 0 ? ["", ...prevVerifyLines] : []),
    "",
    "Next steps for this round:",
    "- Inspect the current workspace state and directly resolve every remaining gap or verification failure.",
    "- Avoid repeating work that already succeeded; focus on closing the delta cleanly.",
    ...verifySection.map((line) => `- ${line}`),
    "",
    ...protocolFooter
  ].join("\n");
}

export interface EvaluateGoalRoundInput {
  readonly round: number;
  readonly maxRounds: number;
  readonly runStatus: "completed" | "failed" | "cancelled";
  readonly summary: string;
  readonly verifyResult?: GoalVerifyResult;
  readonly userStopped?: boolean;
  readonly userPaused?: boolean;
}

export interface GoalRoundDecision {
  readonly nextStatus: GoalStatus;
  readonly shouldContinue: boolean;
  readonly marker: "ACHIEVED" | "CONTINUE" | "BLOCKED" | null;
  readonly reason: string;
  readonly notes?: string;
}

export function evaluateGoalRoundOutcome(
  input: EvaluateGoalRoundInput
): GoalRoundDecision {
  const { marker, notes } = extractGoalMarkers(input.summary);

  if (input.userStopped || input.runStatus === "cancelled") {
    return {
      nextStatus: "stopped",
      shouldContinue: false,
      marker,
      reason: "Goal stopped by user.",
      ...(notes ? { notes } : {})
    };
  }

  // Verification gate has highest authority when configured.
  if (input.verifyResult !== undefined) {
    if (input.verifyResult.exitCode !== 0) {
      if (input.userPaused) {
        return {
          nextStatus: "paused",
          shouldContinue: false,
          marker,
          reason: `Paused after round ${input.round}; verification failed (exit ${input.verifyResult.exitCode}).`,
          ...(notes ? { notes } : {})
        };
      }
      if (input.round >= input.maxRounds) {
        return {
          nextStatus: "max_rounds",
          shouldContinue: false,
          marker,
          reason: `Reached max rounds (${input.maxRounds}); verification still failing (exit ${input.verifyResult.exitCode}).`,
          ...(notes ? { notes } : {})
        };
      }
      return {
        nextStatus: "running",
        shouldContinue: true,
        marker,
        reason: `Verification failed (exit ${input.verifyResult.exitCode}); continuing to round ${input.round + 1}/${input.maxRounds}.`,
        ...(notes ? { notes } : {})
      };
    }

    // Verification command passed (exit 0)!
    if (marker === "BLOCKED") {
      return {
        nextStatus: "blocked",
        shouldContinue: false,
        marker,
        reason: notes
          ? `Goal reported BLOCKED: ${notes}`
          : "Goal reported BLOCKED and needs user input.",
        ...(notes ? { notes } : {})
      };
    }
    if (marker === "CONTINUE") {
      if (input.userPaused) {
        return {
          nextStatus: "paused",
          shouldContinue: false,
          marker,
          reason: `Paused after round ${input.round} (verification passed, agent requested more work).`,
          ...(notes ? { notes } : {})
        };
      }
      if (input.round >= input.maxRounds) {
        return {
          nextStatus: "max_rounds",
          shouldContinue: false,
          marker,
          reason: `Reached max rounds (${input.maxRounds}) while agent requested continuation.`,
          ...(notes ? { notes } : {})
        };
      }
      return {
        nextStatus: "running",
        shouldContinue: true,
        marker,
        reason: `Verification passed, continuing per agent request to round ${input.round + 1}/${input.maxRounds}.`,
        ...(notes ? { notes } : {})
      };
    }
    if (input.runStatus === "completed") {
      return {
        nextStatus: "achieved",
        shouldContinue: false,
        marker: marker ?? "ACHIEVED",
        reason: `Goal achieved and verification passed (exit 0) in ${input.round} round${input.round === 1 ? "" : "s"}.`,
        ...(notes ? { notes } : {})
      };
    }
  }

  // No external verification command configured — rely on run status + explicit markers.
  if (input.runStatus === "completed" && marker === "ACHIEVED") {
    return {
      nextStatus: "achieved",
      shouldContinue: false,
      marker,
      reason: notes
        ? `Goal achieved in ${input.round} round${input.round === 1 ? "" : "s"}: ${notes}`
        : `Goal achieved in ${input.round} round${input.round === 1 ? "" : "s"}.`,
      ...(notes ? { notes } : {})
    };
  }

  if (marker === "BLOCKED") {
    return {
      nextStatus: "blocked",
      shouldContinue: false,
      marker,
      reason: notes
        ? `Goal blocked: ${notes}`
        : "Goal reported BLOCKED and requires user intervention.",
      ...(notes ? { notes } : {})
    };
  }

  if (input.userPaused) {
    return {
      nextStatus: "paused",
      shouldContinue: false,
      marker,
      reason: `Goal paused after round ${input.round}/${input.maxRounds}. Use /goal resume to continue.`,
      ...(notes ? { notes } : {})
    };
  }

  if (input.round >= input.maxRounds) {
    return {
      nextStatus: "max_rounds",
      shouldContinue: false,
      marker,
      reason: `Reached max rounds (${input.maxRounds}) without GOAL_STATUS: ACHIEVED. Use /goal resume to continue.`,
      ...(notes ? { notes } : {})
    };
  }

  return {
    nextStatus: "running",
    shouldContinue: true,
    marker,
    reason:
      input.runStatus === "failed"
        ? `Round ${input.round} failed; retrying autonomously in round ${input.round + 1}/${input.maxRounds}.`
        : `Goal not yet certified achieved; continuing to round ${input.round + 1}/${input.maxRounds}.`,
    ...(notes ? { notes } : {})
  };
}

export function formatGoalStatusText(goal: GoalModeState | null): string {
  if (!goal) {
    return [
      "No active /goal run.",
      'Start one with: /goal [--max N] [--verify "<cmd>"] <objective>'
    ].join("\n");
  }
  const lines = [
    `Goal [${goal.status}${goal.selfManage ? " · self-manage" : ""}] · round ${goal.currentRound}/${goal.maxRounds}`,
    `Objective: ${goal.objective}`,
    ...(goal.verifyCommand ? [`Verify: ${goal.verifyCommand}`] : []),
    ...(goal.lastNote ? [`Latest: ${goal.lastNote}`] : [])
  ];
  if (goal.rounds.length > 0) {
    lines.push("Rounds:");
    for (const r of goal.rounds.slice(-5)) {
      const verifyTag =
        r.verifyResult !== undefined
          ? ` · verify=${r.verifyResult.exitCode === 0 ? "pass" : `exit ${r.verifyResult.exitCode}`}`
          : "";
      const sec = Math.max(0, Math.round((r.finishedAt - r.startedAt) / 1_000));
      lines.push(
        `  #${r.round} [${r.runStatus}${r.marker ? `/${r.marker}` : ""}${verifyTag}] (${sec}s)${
          r.notes ? ` — ${r.notes}` : ""
        }`
      );
    }
  }
  if (goal.status === "running") {
    lines.push("Control: /goal pause (after current round) · /goal stop");
  } else if (
    goal.status === "paused" ||
    goal.status === "max_rounds" ||
    goal.status === "blocked"
  ) {
    lines.push("Control: /goal resume [--max N] · /goal stop");
  }
  return lines.join("\n");
}

export function formatGoalHelpText(): string {
  return [
    "Goal mode commands (persistent autonomous pursuit):",
    '  /goal [--max N] [--verify "<cmd>"] [--self-manage] <objective>   Run thoroughly across rounds until achieved & verified',
    "  /goal [status]                                                   Show active or last goal progress & round history",
    "  /goal pause                                                      Pause after the current round completes",
    "  /goal resume [--max N]                                           Resume a paused, blocked, or max-rounds goal",
    "  /goal stop                                                       Stop the active goal loop immediately"
  ].join("\n");
}

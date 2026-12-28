import { Script, createContext } from "node:vm";
import { repairDeferredArguments } from "./tool-search.js";
import type { ToolContribution, ToolExecutionContext } from "./types.js";

export interface PtcToolOutcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

export interface PtcExecutionOptions {
  readonly timeoutMs?: number;
  readonly maxOutputChars?: number;
  readonly signal?: AbortSignal;
}

export interface PtcExecutionResult {
  readonly ok: boolean;
  readonly output: unknown;
  readonly serialized: string;
  readonly toolCalls: number;
  readonly failedCalls: number;
  readonly error?: string;
}

const DEFAULT_PTC_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

/**
 * Programmatic Tool Calling (PTC `run_code`) sandbox inspired by MiniMax Code
 * Section 3.3: executes an async JavaScript program against registered plugin
 * tools inside a locked-down VM context with NO ambient process, fs, require,
 * or network globals. Every `tools.<name>(args)` call returns a structured
 * `{ ok, value, error }` envelope so one failed call never discards sibling
 * results in `Promise.all(...)`, and large intermediate outputs stay inside
 * the sandbox rather than bloating conversation history.
 */
export async function executePtcProgram(
  code: string,
  tools: readonly ToolContribution[],
  options: PtcExecutionOptions = {}
): Promise<PtcExecutionResult> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_PTC_TIMEOUT_MS);
  const maxOutputChars = Math.max(
    256,
    options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS
  );

  let toolCalls = 0;
  let failedCalls = 0;

  const toolProxy: Record<string, (args?: unknown) => Promise<PtcToolOutcome>> =
    Object.create(null) as Record<
      string,
      (args?: unknown) => Promise<PtcToolOutcome>
    >;

  const execContext: ToolExecutionContext = {
    ...(options.signal ? { signal: options.signal } : {})
  };

  for (const tool of tools) {
    const fn = async (rawArgs?: unknown): Promise<PtcToolOutcome> => {
      toolCalls += 1;
      if (options.signal?.aborted) {
        failedCalls += 1;
        return { ok: false, error: "PTC execution aborted" };
      }
      try {
        const repaired = repairDeferredArguments(rawArgs ?? {});
        const value = await tool.execute(repaired, execContext);
        return { ok: true, value };
      } catch (error: unknown) {
        failedCalls += 1;
        const message =
          error instanceof Error ? error.message : String(error);
        return { ok: false, error: message };
      }
    };
    toolProxy[tool.name] = fn;
    const safeAlias = tool.name.replace(/[^a-zA-Z0-9_$]/g, "_");
    if (!(safeAlias in toolProxy)) {
      toolProxy[safeAlias] = fn;
    }
  }

  Object.freeze(toolProxy);

  const sandbox = createContext(
    Object.assign(Object.create(null) as Record<string, unknown>, {
      tools: toolProxy,
      JSON,
      Math,
      Date,
      Array,
      Object,
      Map,
      Set,
      Promise,
      RegExp,
      Number,
      String,
      Boolean,
      Error
    }),
    {
      codeGeneration: { strings: false, wasm: false }
    }
  );

  const wrappedSource = `(async () => {\n${code}\n})()`;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const script = new Script(wrappedSource, { filename: "ateam-ptc.js" });
    const execution = Promise.resolve(
      script.runInContext(sandbox, { timeout: timeoutMs }) as Promise<unknown>
    );
    void execution.catch(() => undefined);
    const value = await Promise.race([
      execution,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`PTC program timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
        timer.unref?.();
      })
    ]);

    const serialized = serializeBounded(value, maxOutputChars);
    return {
      ok: true,
      output: value,
      serialized,
      toolCalls,
      failedCalls
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      output: null,
      serialized: "",
      toolCalls,
      failedCalls,
      error: message
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function serializeBounded(value: unknown, maxChars: number): string {
  if (value === undefined) return "undefined";
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

import type { ZodType } from "zod";

export function extractJsonValue(text: string): unknown {
  const candidates: string[] = [];
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fencePattern)) {
    const candidate = match[1]?.trim();
    if (candidate) candidates.push(candidate);
  }

  const trimmed = text.trim();
  candidates.push(trimmed);

  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== "{") continue;
    const candidate = extractBalancedObject(trimmed, index);
    if (candidate) candidates.push(candidate);
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error("No valid JSON object found in agent response");
}

export function parseWithSchema<T>(text: string, schema: ZodType<T>): T {
  const value = extractJsonValue(text);
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(
      `Agent response did not match the expected schema: ${result.error.message}`
    );
  }
  return result.data;
}

function extractBalancedObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  return undefined;
}

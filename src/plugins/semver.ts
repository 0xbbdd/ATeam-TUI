export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly build: readonly string[];
  readonly raw: string;
}

const SEMVER_PATTERN =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(input: string): Semver | null {
  const trimmed = input.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  const build = match[5] ? match[5].split(".") : [];

  return {
    major,
    minor,
    patch,
    prerelease,
    build,
    raw: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ""}${match[5] ? `+${match[5]}` : ""}`
  };
}

export function isValidSemver(input: string): boolean {
  return parseSemver(input) !== null;
}

export function compareSemver(left: string | Semver, right: string | Semver): number {
  const a = typeof left === "string" ? parseSemver(left) : left;
  const b = typeof right === "string" ? parseSemver(right) : right;
  if (!a || !b) {
    throw new Error(
      `Invalid semver comparison: "${typeof left === "string" ? left : left.raw}" vs "${typeof right === "string" ? right : right.raw}"`
    );
  }

  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const leftPart = a.prerelease[i];
    const rightPart = b.prerelease[i];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    if (typeof leftPart === "number" && typeof rightPart === "number") {
      return leftPart - rightPart;
    }
    if (typeof leftPart === "number") return -1;
    if (typeof rightPart === "number") return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  return compareSemver(a, b) > 0;
}

/**
 * Evaluates a SemVer range supporting exact, caret (^), tilde (~), wildcards
 * (*, 1.x, 1.2.x), comparators (>=, <=, >, <, =), space-separated AND clauses,
 * and `||`-separated OR clauses.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;

  const trimmed = range.trim();
  if (trimmed.length === 0 || trimmed === "*" || trimmed.toLowerCase() === "x") {
    return true;
  }

  const orClauses = trimmed
    .split("||")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (orClauses.length === 0) return false;

  return orClauses.some((clause) => {
    const tokens = clause.split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length === 0) return false;
    return tokens.every((token) => satisfiesComparator(parsed, token));
  });
}

function satisfiesComparator(version: Semver, token: string): boolean {
  if (token === "*" || token.toLowerCase() === "x") return true;

  if (token.startsWith("^")) {
    const base = parsePartialVersion(token.slice(1));
    if (!base) return false;
    const min = makeSemver(base.major, base.minor ?? 0, base.patch ?? 0, base.prerelease);
    const max =
      base.major > 0
        ? makeSemver(base.major + 1, 0, 0, [0])
        : base.minor === undefined
          ? makeSemver(1, 0, 0, [0])
          : base.minor > 0
            ? makeSemver(0, base.minor + 1, 0, [0])
            : base.patch === undefined
              ? makeSemver(0, 1, 0, [0])
              : makeSemver(0, 0, base.patch + 1, [0]);
    return compareSemver(version, min) >= 0 && compareSemver(version, max) < 0;
  }

  if (token.startsWith("~")) {
    const base = parsePartialVersion(token.slice(1));
    if (!base) return false;
    const min = makeSemver(base.major, base.minor ?? 0, base.patch ?? 0, base.prerelease);
    const max =
      base.minor === undefined
        ? makeSemver(base.major + 1, 0, 0, [0])
        : makeSemver(base.major, base.minor + 1, 0, [0]);
    return compareSemver(version, min) >= 0 && compareSemver(version, max) < 0;
  }

  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(token);
  if (opMatch) {
    const op = opMatch[1]!;
    const target = parsePartialVersion(opMatch[2]!);
    if (!target) return false;
    const bound = makeSemver(
      target.major,
      target.minor ?? 0,
      target.patch ?? 0,
      target.prerelease
    );
    const cmp = compareSemver(version, bound);
    switch (op) {
      case ">=":
        return cmp >= 0;
      case "<=":
        return cmp <= 0;
      case ">":
        return cmp > 0;
      case "<":
        return cmp < 0;
      case "=":
        return cmp === 0;
    }
  }

  // Wildcard forms like 1.x, 1.2.x, 1.*, 1.2
  if (/[xX*]/.test(token) || /^\d+(?:\.\d+)?$/.test(token)) {
    const parts = token.replace(/^v/, "").split(".");
    const major = parseWildcardPart(parts[0]);
    const minor = parseWildcardPart(parts[1]);
    const patch = parseWildcardPart(parts[2]);
    if (major === "invalid" || minor === "invalid" || patch === "invalid") {
      return false;
    }
    if (major !== undefined && version.major !== major) return false;
    if (minor !== undefined && version.minor !== minor) return false;
    if (patch !== undefined && version.patch !== patch) return false;
    return true;
  }

  const exact = parseSemver(token);
  if (!exact) return false;
  return compareSemver(version, exact) === 0;
}

function parseWildcardPart(
  part: string | undefined
): number | undefined | "invalid" {
  if (part === undefined || part === "*" || part.toLowerCase() === "x") {
    return undefined;
  }
  if (!/^\d+$/.test(part)) return "invalid";
  return Number(part);
}

function parsePartialVersion(raw: string): {
  major: number;
  minor?: number;
  patch?: number;
  prerelease?: readonly (string | number)[];
} | null {
  const full = parseSemver(raw);
  if (full) {
    return {
      major: full.major,
      minor: full.minor,
      patch: full.patch,
      prerelease: full.prerelease
    };
  }
  const partial = /^v?(\d+)(?:\.(\d+))?(?:\.[xX*])?$/.exec(raw.trim());
  if (!partial) return null;
  const major = Number(partial[1]);
  const minor = partial[2] !== undefined ? Number(partial[2]) : undefined;
  return minor === undefined ? { major } : { major, minor };
}

function makeSemver(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly (string | number)[] = []
): Semver {
  return {
    major,
    minor,
    patch,
    prerelease,
    build: [],
    raw: `${major}.${minor}.${patch}`
  };
}

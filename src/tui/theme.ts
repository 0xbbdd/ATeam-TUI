export type TuiThemeMode = "system" | "dark" | "light";
export type ResolvedThemeMode = "dark" | "light";

export const THEME_MODES: readonly TuiThemeMode[] = [
  "system",
  "dark",
  "light"
] as const;

export interface TuiThemePalette {
  readonly mode: ResolvedThemeMode;
  readonly accent: string;
  readonly accentSecondary: string;
  readonly border: string;
  readonly borderFocused: string;
  readonly text: string;
  readonly muted: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly selectionBg: string;
  readonly selectionFg: string;
  readonly primaryButtonBg: string;
  readonly primaryButtonFg: string;
  readonly dangerButtonBg: string;
  readonly dangerButtonFg: string;
  readonly userMessageBg: string;
  readonly userMessageFg: string;
  readonly userRole: string;
  readonly plannerRole: string;
  readonly workerRole: string;
  readonly systemRole: string;
  readonly errorRole: string;
}

export interface TuiThemeState {
  readonly mode: TuiThemeMode;
  readonly resolved: ResolvedThemeMode;
  readonly palette: TuiThemePalette;
}

export type SystemThemeDetector = () => ResolvedThemeMode;

export const DARK_THEME: TuiThemePalette = Object.freeze({
  mode: "dark",
  accent: "cyan",
  accentSecondary: "magenta",
  border: "gray",
  borderFocused: "cyan",
  text: "white",
  muted: "gray",
  success: "green",
  warning: "yellow",
  danger: "red",
  selectionBg: "blue",
  selectionFg: "black",
  primaryButtonBg: "cyan",
  primaryButtonFg: "black",
  dangerButtonBg: "red",
  dangerButtonFg: "black",
  userMessageBg: "#262c36",
  userMessageFg: "white",
  userRole: "white",
  plannerRole: "cyan",
  workerRole: "magenta",
  systemRole: "yellow",
  errorRole: "red"
});

export const LIGHT_THEME: TuiThemePalette = Object.freeze({
  mode: "light",
  accent: "blue",
  accentSecondary: "magenta",
  border: "gray",
  borderFocused: "blue",
  text: "black",
  muted: "gray",
  success: "green",
  warning: "yellow",
  danger: "red",
  selectionBg: "cyan",
  selectionFg: "black",
  primaryButtonBg: "blue",
  primaryButtonFg: "white",
  dangerButtonBg: "red",
  dangerButtonFg: "white",
  userMessageBg: "#e2e8f0",
  userMessageFg: "black",
  userRole: "black",
  plannerRole: "blue",
  workerRole: "magenta",
  systemRole: "yellow",
  errorRole: "red"
});

export function isThemeMode(value: unknown): value is TuiThemeMode {
  return value === "system" || value === "dark" || value === "light";
}

/**
 * Detects the preferred system/terminal color scheme from standard environment
 * cues without blocking on external subprocesses. Defaults to "dark".
 */
export function detectSystemTheme(
  env: NodeJS.ProcessEnv = process.env
): ResolvedThemeMode {
  const explicit = env.ATEAM_THEME?.trim().toLowerCase();
  if (explicit === "light" || explicit === "dark") {
    return explicit;
  }

  // Standard xterm/iTerm2/Konsole convention: "<fg>;<bg>" or "<fg>;<extra>;<bg>".
  // ANSI background colors 0-6 and 8 are dark; 7 and 9-15 are light.
  const colorfgbg = env.COLORFGBG?.trim();
  if (colorfgbg) {
    const parts = colorfgbg.split(";").map((part) => Number(part));
    const bg = parts.at(-1);
    if (bg !== undefined && Number.isInteger(bg) && bg >= 0 && bg <= 15) {
      return bg === 7 || bg >= 9 ? "light" : "dark";
    }
  }

  const hintVars = [
    env.VSCODE_COLOR_THEME_KIND,
    env.GTK_THEME,
    env.KDE_COLOR_SCHEME
  ];
  for (const raw of hintVars) {
    const normalized = raw?.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized.includes("dark")) return "dark";
    if (normalized.includes("light")) return "light";
  }

  return "dark";
}

export function resolveThemeMode(
  mode: TuiThemeMode,
  detect: SystemThemeDetector = detectSystemTheme
): ResolvedThemeMode {
  if (mode === "light" || mode === "dark") return mode;
  return detect();
}

export function getThemePalette(
  mode: TuiThemeMode,
  detect: SystemThemeDetector = detectSystemTheme
): TuiThemePalette {
  return resolveThemeMode(mode, detect) === "light" ? LIGHT_THEME : DARK_THEME;
}

export function createThemeState(
  mode: TuiThemeMode = "system",
  detect: SystemThemeDetector = detectSystemTheme
): TuiThemeState {
  const resolved = resolveThemeMode(mode, detect);
  return {
    mode,
    resolved,
    palette: resolved === "light" ? LIGHT_THEME : DARK_THEME
  };
}

export function formatThemeLabel(
  mode: TuiThemeMode,
  resolved: ResolvedThemeMode
): string {
  return mode === "system" ? `system (${resolved})` : mode;
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createManagementController } from "../../src/cli/management.js";
import {
  ConfigError,
  ensureGlobalConfig,
  globalDatabasePath,
  parseConfig,
  readGlobalConfig
} from "../../src/config/index.js";
import {
  DARK_THEME,
  LIGHT_THEME,
  THEME_MODES,
  createThemeState,
  detectSystemTheme,
  formatThemeLabel,
  getThemePalette,
  isThemeMode,
  resolveThemeMode
} from "../../src/tui/index.js";

const tempDirs: string[] = [];
const originalHome = process.env.ATEAM_HOME;

afterEach(async () => {
  if (originalHome === undefined) delete process.env.ATEAM_HOME;
  else process.env.ATEAM_HOME = originalHome;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("Theme interface and persistence", () => {
  it("supports system, dark, and light modes with deterministic system detection", () => {
    expect(THEME_MODES).toEqual(["system", "dark", "light"]);
    expect(isThemeMode("system")).toBe(true);
    expect(isThemeMode("dark")).toBe(true);
    expect(isThemeMode("light")).toBe(true);
    expect(isThemeMode("solarized")).toBe(false);

    expect(detectSystemTheme({ ATEAM_THEME: "light" })).toBe("light");
    expect(detectSystemTheme({ ATEAM_THEME: "dark" })).toBe("dark");
    expect(detectSystemTheme({ COLORFGBG: "0;15" })).toBe("light");
    expect(detectSystemTheme({ COLORFGBG: "15;0" })).toBe("dark");
    expect(detectSystemTheme({ COLORFGBG: "0;default;7" })).toBe("light");
    expect(detectSystemTheme({ GTK_THEME: "Adwaita:dark" })).toBe("dark");
    expect(detectSystemTheme({ GTK_THEME: "Adwaita-light" })).toBe("light");
    expect(detectSystemTheme({ VSCODE_COLOR_THEME_KIND: "Light" })).toBe("light");
    expect(detectSystemTheme({})).toBe("dark");

    expect(resolveThemeMode("light", () => "dark")).toBe("light");
    expect(resolveThemeMode("dark", () => "light")).toBe("dark");
    expect(resolveThemeMode("system", () => "light")).toBe("light");
    expect(resolveThemeMode("system", () => "dark")).toBe("dark");

    expect(getThemePalette("light")).toBe(LIGHT_THEME);
    expect(getThemePalette("dark")).toBe(DARK_THEME);
    expect(createThemeState("system", () => "light")).toEqual({
      mode: "system",
      resolved: "light",
      palette: LIGHT_THEME
    });
    expect(formatThemeLabel("system", "light")).toBe("system (light)");
    expect(formatThemeLabel("dark", "dark")).toBe("dark");
  });

  it("validates ui.theme in config and persists changes via management controller", async () => {
    expect(parseConfig({}).ui.theme).toBe("system");
    expect(parseConfig({ ui: { theme: "light" } }).ui.theme).toBe("light");
    expect(parseConfig({ ui: { theme: "dark" } }).ui.theme).toBe("dark");
    expect(() => parseConfig({ ui: { theme: "invalid" } })).toThrow(ConfigError);

    const home = await mkdtemp(join(tmpdir(), "ateam-theme-mgmt-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;
    const { configPath } = ensureGlobalConfig();
    const controller = createManagementController({
      configPath,
      databasePath: globalDatabasePath()
    });

    const initial = await controller.refresh();
    expect(initial.theme).toBe("system");

    const light = await controller.setTheme!("light");
    expect(light.theme).toBe("light");
    expect(readGlobalConfig(configPath).ui.theme).toBe("light");

    const dark = await controller.save({
      plannerHarness: light.plannerHarness,
      plannerModel: light.plannerModel,
      workerHarness: light.workerHarness,
      workerModel: light.workerModel,
      permissionPolicy: light.permissionPolicy,
      maxConcurrency: light.maxConcurrency,
      theme: "dark"
    });
    expect(dark.theme).toBe("dark");
    expect(readGlobalConfig(configPath).ui.theme).toBe("dark");
  });
});

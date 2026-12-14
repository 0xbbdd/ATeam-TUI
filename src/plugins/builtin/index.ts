import type { Plugin } from "../types.js";
import {
  createWebUiPlugin,
  type WebUiPluginOptions
} from "./web-ui.js";

export function createBuiltinPlugins(
  options: WebUiPluginOptions = {}
): readonly Plugin[] {
  return [createWebUiPlugin(options)];
}

export * from "./web-ui.js";

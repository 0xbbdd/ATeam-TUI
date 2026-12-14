import type { TuiFileController } from "../cli/file-controller.js";
import type { TuiTerminalController } from "../cli/terminal-controller.js";
import type {
  TuiManagementController,
  TuiTab
} from "../tui/management.js";
import type { TuiState, TuiStore } from "../tui/store.js";

export type WebPanel = "sessions" | "files" | "terminal";

export interface WebUiSnapshot {
  readonly activeTab: TuiTab;
  readonly focusArea: "main" | WebPanel | "plugin";
  readonly openPanels: Record<WebPanel, boolean>;
  readonly pluginPanels: readonly {
    id: string;
    title: string;
    location: "left" | "right" | "bottom";
  }[];
}

export interface TuiWebBridge {
  readonly store: TuiStore;
  readonly managementController?: TuiManagementController;
  readonly fileController?: TuiFileController;
  readonly terminalController?: TuiTerminalController;
  submitGoal(goal: string): boolean;
  navigate(tab: TuiTab): void;
  setPanel(panel: WebPanel, open: boolean): void;
  snapshot(): WebUiSnapshot;
  state(): TuiState;
}

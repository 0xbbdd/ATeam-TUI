import type { TuiFileController } from "../cli/file-controller.js";
import type { TuiTerminalController } from "../cli/terminal-controller.js";
import type { GoalModeState } from "../tui/goal.js";
import type {
  TuiManagementController,
  TuiTab
} from "../tui/management.js";
import type { ScheduleSnapshot } from "../tui/scheduler.js";
import type { TuiState, TuiStore } from "../tui/store.js";
import type { PluginRegistry } from "./registry.js";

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
  readonly pluginRegistry?: PluginRegistry;
  readonly managementController?: TuiManagementController;
  readonly fileController?: TuiFileController;
  readonly terminalController?: TuiTerminalController;
  submitGoal(goal: string): boolean;
  steer?(text: string): boolean;
  queue?(text: string): boolean;
  clearQueue?(): number;
  selectWorker?(taskId: string): boolean;
  returnToPlanner?(): void;
  sendWorkerMessage?(taskId: string, message: string): boolean;
  observeBtw?(question?: string): boolean;
  dismissBtw?(): void;
  withdrawBoardClaim?(claimId: string, reason?: string): boolean;
  schedules?(): ScheduleSnapshot;
  runScheduleCommand?(args: string): string;
  goalMode?(): GoalModeState | null;
  runGoalCommand?(args: string): string;
  navigate(tab: TuiTab): void;
  setPanel(panel: WebPanel, open: boolean): void;
  snapshot(): WebUiSnapshot;
  state(): TuiState;
}

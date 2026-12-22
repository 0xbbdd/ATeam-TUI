import { useCallback, useEffect, useRef, useState } from "react";
import type { PanelContribution } from "../../plugins/index.js";
import type {
  TuiWorkbenchFocus,
  TuiWorkbenchPanel,
  TuiWorkbenchPanelState
} from "../views/primitives.js";

const DEFAULT_WORKBENCH_PANELS: TuiWorkbenchPanelState = {
  sessions: false,
  files: false,
  terminal: false
};

export interface UseWorkbenchPanelsOptions {
  initialPanels?: Partial<TuiWorkbenchPanelState> | undefined;
  pluginPanels: readonly PanelContribution[];
}

export function useWorkbenchPanels({
  initialPanels,
  pluginPanels
}: UseWorkbenchPanelsOptions) {
  const [openPanels, setOpenPanels] = useState<TuiWorkbenchPanelState>(() => ({
    ...DEFAULT_WORKBENCH_PANELS,
    ...initialPanels
  }));
  const openPanelsRef = useRef(openPanels);
  const [focusArea, setFocusArea] = useState<TuiWorkbenchFocus>("main");
  const focusAreaRef = useRef<TuiWorkbenchFocus>("main");
  const [activePluginPanelId, setActivePluginPanelId] = useState<string | null>(
    null
  );

  const activePluginPanel =
    pluginPanels.find((panel) => panel.id === activePluginPanelId) ?? null;

  const updateOpenPanels = useCallback(
    (
      update: (current: TuiWorkbenchPanelState) => TuiWorkbenchPanelState
    ): void => {
      const next = update(openPanelsRef.current);
      openPanelsRef.current = next;
      setOpenPanels(next);
    },
    []
  );

  const updateFocusArea = useCallback(
    (
      update:
        | TuiWorkbenchFocus
        | ((current: TuiWorkbenchFocus) => TuiWorkbenchFocus)
    ): void => {
      const next =
        typeof update === "function" ? update(focusAreaRef.current) : update;
      focusAreaRef.current = next;
      setFocusArea(next);
    },
    []
  );

  const closePanel = useCallback(
    (panel: TuiWorkbenchPanel): void => {
      updateOpenPanels((current) => ({ ...current, [panel]: false }));
      updateFocusArea((focus) => (focus === panel ? "main" : focus));
    },
    [updateFocusArea, updateOpenPanels]
  );

  const focusPanel = useCallback(
    (panel: TuiWorkbenchPanel): void => {
      updateOpenPanels((current) =>
        current[panel] ? current : { ...current, [panel]: true }
      );
      updateFocusArea(panel);
    },
    [updateFocusArea, updateOpenPanels]
  );

  const togglePanel = useCallback(
    (panel: TuiWorkbenchPanel): void => {
      if (openPanelsRef.current[panel]) {
        if (focusAreaRef.current === panel) {
          closePanel(panel);
        } else {
          updateFocusArea(panel);
        }
        return;
      }
      updateOpenPanels((current) => ({ ...current, [panel]: true }));
      updateFocusArea(panel);
    },
    [closePanel, updateFocusArea, updateOpenPanels]
  );

  const blurPanel = useCallback((): void => {
    updateFocusArea("main");
  }, [updateFocusArea]);

  const focusSessions = useCallback((): void => {
    focusPanel("sessions");
  }, [focusPanel]);

  const closeSessions = useCallback((): void => {
    closePanel("sessions");
  }, [closePanel]);

  const focusFiles = useCallback((): void => {
    focusPanel("files");
  }, [focusPanel]);

  const closeFiles = useCallback((): void => {
    closePanel("files");
  }, [closePanel]);

  const focusTerminal = useCallback((): void => {
    focusPanel("terminal");
  }, [focusPanel]);

  const closeTerminal = useCallback((): void => {
    closePanel("terminal");
  }, [closePanel]);

  const focusPlugin = useCallback((): void => {
    updateFocusArea("plugin");
  }, [updateFocusArea]);

  const closePluginPanel = useCallback((): void => {
    setActivePluginPanelId(null);
    updateFocusArea("main");
  }, [updateFocusArea]);

  const togglePluginPanel = useCallback(
    (panelId: string): void => {
      if (
        activePluginPanelId === panelId &&
        focusAreaRef.current === "plugin"
      ) {
        closePluginPanel();
        return;
      }
      setActivePluginPanelId(panelId);
      updateFocusArea("plugin");
    },
    [activePluginPanelId, closePluginPanel, updateFocusArea]
  );

  const setWebPanel = useCallback(
    (panel: TuiWorkbenchPanel, open: boolean): void => {
      if (open) {
        updateOpenPanels((current) => ({ ...current, [panel]: true }));
        updateFocusArea(panel);
      } else {
        closePanel(panel);
      }
    },
    [closePanel, updateFocusArea, updateOpenPanels]
  );

  useEffect(() => {
    if (
      activePluginPanelId !== null &&
      !pluginPanels.some((panel) => panel.id === activePluginPanelId)
    ) {
      setActivePluginPanelId(null);
      updateFocusArea((current) => (current === "plugin" ? "main" : current));
    }
  }, [activePluginPanelId, pluginPanels, updateFocusArea]);

  return {
    openPanels,
    openPanelsRef,
    focusArea,
    focusAreaRef,
    activePluginPanelId,
    activePluginPanel,
    updateFocusArea,
    closePanel,
    focusPanel,
    togglePanel,
    blurPanel,
    focusSessions,
    closeSessions,
    focusFiles,
    closeFiles,
    focusTerminal,
    closeTerminal,
    focusPlugin,
    closePluginPanel,
    togglePluginPanel,
    setWebPanel
  };
}

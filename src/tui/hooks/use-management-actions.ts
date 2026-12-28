import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  TuiManagementController,
  TuiManagementSnapshot,
  TuiMemoryScope
} from "../management.js";
import type { TuiStore } from "../store.js";
import {
  EMPTY_INSTALL_STATE,
  EMPTY_MEMORY_ACTION_STATE,
  EMPTY_PLUGIN_ACTION_STATE,
  EMPTY_REFRESH_STATE,
  EMPTY_SAVE_STATE,
  errorMessage,
  type InstallState,
  type MemoryActionState,
  type MemoryScopeFilter,
  type PluginActionState,
  type RefreshState,
  type SaveState
} from "../views/primitives.js";
import {
  CONFIG_FIELDS,
  MEMORY_SCOPE_FILTERS,
  adjustManagement,
  cycleValue,
  managementUpdate
} from "../views/settings.js";

export interface UseManagementActionsOptions {
  store: TuiStore;
  displayCwd: string;
  management: TuiManagementSnapshot;
  setManagement: React.Dispatch<React.SetStateAction<TuiManagementSnapshot>>;
  managementController?: TuiManagementController | undefined;
  mountedRef: React.RefObject<boolean>;
}

export function useManagementActions({
  store,
  displayCwd,
  management,
  setManagement,
  managementController,
  mountedRef
}: UseManagementActionsOptions) {
  const [selectedConfigField, setSelectedConfigField] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>(EMPTY_SAVE_STATE);
  const [refreshState, setRefreshState] =
    useState<RefreshState>(EMPTY_REFRESH_STATE);
  const [installState, setInstallState] =
    useState<InstallState>(EMPTY_INSTALL_STATE);
  const [selectedAgentIndex, setSelectedAgentIndex] = useState(0);
  const [selectedPluginIndex, setSelectedPluginIndex] = useState(0);
  const [pluginActionState, setPluginActionState] = useState<PluginActionState>(
    EMPTY_PLUGIN_ACTION_STATE
  );
  const [selectedMemoryIndex, setSelectedMemoryIndex] = useState(0);
  const [selectedRoleIndex, setSelectedRoleIndex] = useState(0);
  const [roleActionState, setRoleActionState] = useState<MemoryActionState>(
    EMPTY_MEMORY_ACTION_STATE
  );
  const [memoryScopeFilter, setMemoryScopeFilter] =
    useState<MemoryScopeFilter>("all");
  const [addingMemory, setAddingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memoryActionState, setMemoryActionState] = useState<MemoryActionState>(
    EMPTY_MEMORY_ACTION_STATE
  );
  const [configDirty, setConfigDirty] = useState(false);
  const [editingModelField, setEditingModelField] = useState<
    "plannerModel" | "workerModel" | null
  >(null);
  const [modelDraft, setModelDraft] = useState("");

  const refreshManagement = useCallback(async (): Promise<void> => {
    if (!managementController) return;
    setRefreshState({ status: "refreshing", message: "" });
    try {
      const next = await managementController.refresh();
      if (!mountedRef.current) return;
      setManagement(next);
      setConfigDirty(false);
      setSaveState(EMPTY_SAVE_STATE);
      setRefreshState(EMPTY_REFRESH_STATE);
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setRefreshState({
        status: "error",
        message: `Refresh failed: ${errorMessage(error)}`
      });
    }
  }, [managementController, mountedRef, setManagement]);

  useEffect(() => {
    void refreshManagement();
  }, [refreshManagement]);

  const changeConfigValue = useCallback(
    (delta: number): void => {
      const field = CONFIG_FIELDS[selectedConfigField]?.key;
      if (!field || field === "plannerModel" || field === "workerModel") return;
      setManagement((current) => adjustManagement(current, field, delta));
      setConfigDirty(true);
      setSaveState(EMPTY_SAVE_STATE);
    },
    [selectedConfigField, setManagement]
  );

  const saveConfig = useCallback(async (): Promise<void> => {
    if (!managementController) {
      setSaveState({
        status: "error",
        message: "Save failed: management controller is not connected."
      });
      return;
    }

    setSaveState({ status: "saving", message: "Saving configuration…" });
    const update = managementUpdate(management);
    try {
      const next = await managementController.save(update);
      if (!mountedRef.current) return;
      setManagement(next);
      setConfigDirty(false);
      setSaveState({ status: "saved", message: "Saved." });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setSaveState({
        status: "error",
        message: `Save failed: ${errorMessage(error)}`
      });
    }
  }, [management, managementController, mountedRef, setManagement]);

  const clampedAgentIndex =
    management.agents.length === 0
      ? 0
      : Math.min(selectedAgentIndex, management.agents.length - 1);

  const installSelectedAgent = useCallback(async (): Promise<void> => {
    const agent = management.agents[clampedAgentIndex];
    if (!managementController) {
      setInstallState({
        status: "error",
        message: "Install failed: management controller is not connected."
      });
      return;
    }
    if (!agent) return;
    if (!agent.installable) {
      setInstallState({
        status: "error",
        message: `${agent.id} does not provide an install command.`
      });
      return;
    }
    setInstallState({
      status: "installing",
      message: `Installing ${agent.id}…`
    });
    try {
      const next = await managementController.installAgent(agent.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setInstallState({
        status: "installed",
        message: `${agent.id} installed.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setInstallState({
        status: "error",
        message: `Install failed: ${errorMessage(error)}`
      });
    }
  }, [
    clampedAgentIndex,
    management.agents,
    managementController,
    mountedRef,
    setManagement
  ]);

  const updateSelectedAgent = useCallback(async (): Promise<void> => {
    const agent = management.agents[clampedAgentIndex];
    if (!managementController) {
      setInstallState({
        status: "error",
        message: "Update failed: management controller is not connected."
      });
      return;
    }
    if (!agent) return;
    if (!agent.updatable) {
      setInstallState({
        status: "error",
        message: `${agent.id} does not provide an update command.`
      });
      return;
    }
    setInstallState({
      status: "installing",
      message: `Updating ${agent.id}…`
    });
    try {
      const next = await managementController.updateAgent(agent.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setInstallState({
        status: "installed",
        message: `${agent.id} updated.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setInstallState({
        status: "error",
        message: `Update failed: ${errorMessage(error)}`
      });
    }
  }, [
    management.agents,
    managementController,
    mountedRef,
    selectedAgentIndex,
    setManagement
  ]);

  const installAllAgents = useCallback(async (): Promise<void> => {
    if (!managementController) {
      setInstallState({
        status: "error",
        message: "Install failed: management controller is not connected."
      });
      return;
    }
    setInstallState({
      status: "installing",
      message: "Installing missing agents…"
    });
    try {
      const next = await managementController.installAll();
      if (!mountedRef.current) return;
      setManagement(next);
      setInstallState({
        status: "installed",
        message: "Agent installation completed."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setInstallState({
        status: "error",
        message: `Install failed: ${errorMessage(error)}`
      });
    }
  }, [managementController, mountedRef, setManagement]);

  const managedPlugins = useMemo(
    () => management.plugins ?? [],
    [management.plugins]
  );
  const clampedPluginIndex =
    managedPlugins.length === 0
      ? 0
      : Math.min(selectedPluginIndex, managedPlugins.length - 1);

  const toggleSelectedPlugin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.setPluginEnabled) {
      setPluginActionState({
        status: "error",
        message: "Plugin management is not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin and cannot be disabled.`
      });
      return;
    }
    const nextEnabled = !plugin.enabled;
    setPluginActionState({
      status: "working",
      message: `${nextEnabled ? "Enabling" : "Disabling"} ${plugin.id}…`
    });
    try {
      const next = await managementController.setPluginEnabled(
        plugin.id,
        nextEnabled
      );
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `${nextEnabled ? "Enabled" : "Disabled"} ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Plugin update failed: ${errorMessage(error)}`
      });
    }
  }, [
    clampedPluginIndex,
    managedPlugins,
    managementController,
    mountedRef,
    setManagement
  ]);

  const reloadAllPlugins = useCallback(async (): Promise<void> => {
    if (!managementController?.reloadPlugins) {
      setPluginActionState({
        status: "error",
        message: "Plugin reload is not connected."
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: "Reloading plugins…"
    });
    try {
      const next = await managementController.reloadPlugins();
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: "Plugins reloaded."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Reload failed: ${errorMessage(error)}`
      });
    }
  }, [managementController, mountedRef, setManagement]);

  const checkSelectedPluginUpdates = useCallback(async (): Promise<void> => {
    if (!managementController?.checkPluginUpdates) {
      setPluginActionState({
        status: "error",
        message: "Plugin update check is not connected."
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: "Checking plugin updates…"
    });
    try {
      const next = await managementController.checkPluginUpdates();
      if (!mountedRef.current) return;
      setManagement(next);
      const count = (next.plugins ?? []).filter(
        (plugin) => plugin.updatable
      ).length;
      setPluginActionState({
        status: "done",
        message:
          count > 0
            ? `Found ${count} plugin update${count === 1 ? "" : "s"}.`
            : "All plugins are up to date."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Update check failed: ${errorMessage(error)}`
      });
    }
  }, [managementController, mountedRef, setManagement]);

  const updateSelectedPlugin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.updatePlugin) {
      setPluginActionState({
        status: "error",
        message: "Plugin updates are not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin.`
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: `Updating ${plugin.id}…`
    });
    try {
      const next = await managementController.updatePlugin(plugin.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `Updated ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Update failed: ${errorMessage(error)}`
      });
    }
  }, [
    clampedPluginIndex,
    managedPlugins,
    managementController,
    mountedRef,
    setManagement
  ]);

  const updateAllManagedPlugins = useCallback(async (): Promise<void> => {
    if (!managementController?.updateAllPlugins) {
      setPluginActionState({
        status: "error",
        message: "Plugin updates are not connected."
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: "Updating plugins…"
    });
    try {
      const next = await managementController.updateAllPlugins();
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: "Plugin updates completed."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Update all failed: ${errorMessage(error)}`
      });
    }
  }, [managementController, mountedRef, setManagement]);

  const rollbackSelectedPlugin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.rollbackPlugin) {
      setPluginActionState({
        status: "error",
        message: "Plugin rollback is not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin.`
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: `Rolling back ${plugin.id}…`
    });
    try {
      const next = await managementController.rollbackPlugin(plugin.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `Rolled back ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Rollback failed: ${errorMessage(error)}`
      });
    }
  }, [
    clampedPluginIndex,
    managedPlugins,
    managementController,
    mountedRef,
    setManagement
  ]);

  const toggleSelectedPluginPin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.togglePluginPin) {
      setPluginActionState({
        status: "error",
        message: "Plugin pinning is not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin.`
      });
      return;
    }
    const wasPinned = Boolean(plugin.pinnedVersion);
    setPluginActionState({
      status: "working",
      message: `${wasPinned ? "Unpinning" : "Pinning"} ${plugin.id}…`
    });
    try {
      const next = await managementController.togglePluginPin(plugin.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `${wasPinned ? "Unpinned" : "Pinned"} ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Pin failed: ${errorMessage(error)}`
      });
    }
  }, [
    clampedPluginIndex,
    managedPlugins,
    managementController,
    mountedRef,
    setManagement
  ]);

  const cyclePluginAutoUpdate = useCallback(async (): Promise<void> => {
    if (!managementController?.setPluginAutoUpdate) {
      setPluginActionState({
        status: "error",
        message: "Auto-update settings are not connected."
      });
      return;
    }
    const current = management.pluginAutoUpdate ?? {
      enabled: false,
      intervalMinutes: 60,
      autoApply: false
    };
    const nextPatch = !current.enabled
      ? { enabled: true, autoApply: false }
      : !current.autoApply
        ? { enabled: true, autoApply: true }
        : { enabled: false, autoApply: false };
    setPluginActionState({
      status: "working",
      message: "Updating auto-update policy…"
    });
    try {
      const next = await managementController.setPluginAutoUpdate(nextPatch);
      if (!mountedRef.current) return;
      setManagement(next);
      const modeLabel = !nextPatch.enabled
        ? "off"
        : nextPatch.autoApply
          ? "auto-apply"
          : "notify-only";
      setPluginActionState({
        status: "done",
        message: `Auto-update: ${modeLabel}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Auto-update failed: ${errorMessage(error)}`
      });
    }
  }, [management.pluginAutoUpdate, managementController, mountedRef, setManagement]);

  const allMemories = useMemo(
    () => management.memories ?? [],
    [management.memories]
  );
  const filteredMemories = useMemo(
    () =>
      memoryScopeFilter === "all"
        ? allMemories
        : allMemories.filter((memory) => memory.scope === memoryScopeFilter),
    [allMemories, memoryScopeFilter]
  );
  const clampedMemoryIndex =
    filteredMemories.length === 0
      ? 0
      : Math.min(selectedMemoryIndex, filteredMemories.length - 1);

  const cycleMemoryFilter = useCallback((): void => {
    setMemoryScopeFilter((current) =>
      cycleValue(MEMORY_SCOPE_FILTERS, current, 1)
    );
    setSelectedMemoryIndex(0);
  }, []);

  const saveNewMemory = useCallback(
    async (rawContent: string): Promise<void> => {
      const content = rawContent.trim();
      setAddingMemory(false);
      setMemoryDraft("");
      if (content.length === 0) return;
      if (!managementController?.addMemory) {
        setMemoryActionState({
          status: "error",
          message: "Memory storage is not connected."
        });
        return;
      }
      const targetScope: TuiMemoryScope =
        memoryScopeFilter === "all" ? "project" : memoryScopeFilter;
      const scopeKey =
        targetScope === "global"
          ? ""
          : targetScope === "session"
            ? (store.getSnapshot().sessionId ?? displayCwd)
            : targetScope === "role"
              ? "coder"
              : displayCwd;
      setMemoryActionState({
        status: "working",
        message: "Saving memory…"
      });
      try {
        const next = await managementController.addMemory({
          scope: targetScope,
          scopeKey,
          kind: "fact",
          content
        });
        if (!mountedRef.current) return;
        setManagement(next);
        setMemoryActionState({
          status: "done",
          message: `Saved ${targetScope} memory.`
        });
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        setMemoryActionState({
          status: "error",
          message: `Save memory failed: ${errorMessage(error)}`
        });
      }
    },
    [
      displayCwd,
      managementController,
      memoryScopeFilter,
      mountedRef,
      setManagement,
      store
    ]
  );

  const deleteSelectedMemory = useCallback(async (): Promise<void> => {
    const memory = filteredMemories[clampedMemoryIndex];
    if (!memory) return;
    if (!managementController?.deleteMemory) {
      setMemoryActionState({
        status: "error",
        message: "Memory storage is not connected."
      });
      return;
    }
    setMemoryActionState({
      status: "working",
      message: `Deleting ${memory.id}…`
    });
    try {
      const next = await managementController.deleteMemory(memory.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setMemoryActionState({
        status: "done",
        message: `Deleted memory ${memory.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setMemoryActionState({
        status: "error",
        message: `Delete memory failed: ${errorMessage(error)}`
      });
    }
  }, [
    clampedMemoryIndex,
    filteredMemories,
    managementController,
    mountedRef,
    setManagement
  ]);

  const managedRoles = management.roles ?? [];
  const clampedRoleIndex = Math.min(
    selectedRoleIndex,
    Math.max(0, managedRoles.length - 1)
  );

  const saveSelectedRole = useCallback(
    async (scope: "workspace" | "user"): Promise<void> => {
      const role = managedRoles[clampedRoleIndex];
      if (!role) return;
      if (!managementController?.saveRole) {
        setRoleActionState({
          status: "error",
          message: "Role persistence is not connected."
        });
        return;
      }
      setRoleActionState({
        status: "working",
        message: `Saving role "${role.id}" to ${scope}…`
      });
      try {
        const next = await managementController.saveRole(role.id, scope);
        if (!mountedRef.current) return;
        setManagement(next);
        setRoleActionState({
          status: "done",
          message: `Saved role "${role.id}" to ${scope}.`
        });
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        setRoleActionState({
          status: "error",
          message: `Save role failed: ${errorMessage(error)}`
        });
      }
    },
    [clampedRoleIndex, managedRoles, managementController, mountedRef, setManagement]
  );

  const deleteSelectedRole = useCallback(async (): Promise<void> => {
    const role = managedRoles[clampedRoleIndex];
    if (!role) return;
    if (role.scope === "builtin") {
      setRoleActionState({
        status: "error",
        message: `Built-in role "${role.id}" cannot be deleted.`
      });
      return;
    }
    if (!managementController?.deleteRole) {
      setRoleActionState({
        status: "error",
        message: "Role deletion is not connected."
      });
      return;
    }
    setRoleActionState({
      status: "working",
      message: `Deleting role "${role.id}"…`
    });
    try {
      const targetScope =
        role.scope === "ephemeral" ||
        role.scope === "workspace" ||
        role.scope === "user"
          ? role.scope
          : undefined;
      const next = await managementController.deleteRole(role.id, targetScope);
      if (!mountedRef.current) return;
      setManagement(next);
      setRoleActionState({
        status: "done",
        message: `Deleted role "${role.id}".`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setRoleActionState({
        status: "error",
        message: `Delete role failed: ${errorMessage(error)}`
      });
    }
  }, [clampedRoleIndex, managedRoles, managementController, mountedRef, setManagement]);

  return {
    selectedConfigField,
    setSelectedConfigField,
    saveState,
    setSaveState,
    refreshState,
    installState,
    selectedAgentIndex: clampedAgentIndex,
    setSelectedAgentIndex,
    selectedPluginIndex,
    setSelectedPluginIndex,
    pluginActionState,
    selectedRoleIndex,
    setSelectedRoleIndex,
    managedRoles,
    clampedRoleIndex,
    roleActionState,
    saveSelectedRole,
    deleteSelectedRole,
    selectedMemoryIndex,
    setSelectedMemoryIndex,
    memoryScopeFilter,
    addingMemory,
    setAddingMemory,
    memoryDraft,
    setMemoryDraft,
    memoryActionState,
    setMemoryActionState,
    configDirty,
    setConfigDirty,
    editingModelField,
    setEditingModelField,
    modelDraft,
    setModelDraft,
    refreshManagement,
    changeConfigValue,
    saveConfig,
    installSelectedAgent,
    updateSelectedAgent,
    installAllAgents,
    managedPlugins,
    clampedPluginIndex,
    toggleSelectedPlugin,
    reloadAllPlugins,
    checkSelectedPluginUpdates,
    updateSelectedPlugin,
    updateAllManagedPlugins,
    rollbackSelectedPlugin,
    toggleSelectedPluginPin,
    cyclePluginAutoUpdate,
    allMemories,
    filteredMemories,
    clampedMemoryIndex,
    cycleMemoryFilter,
    saveNewMemory,
    deleteSelectedMemory
  };
}

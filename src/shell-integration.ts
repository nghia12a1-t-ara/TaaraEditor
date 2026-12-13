// Windows Explorer integration (shell.rs): "Edit with Taara Editor" on files, "Open with Taara
// Editor" on folders and folder backgrounds, and Taara in every file's "Open with" list.
import { invoke } from "@tauri-apps/api/core";
import { errorMessage } from "./api";
import { settings } from "./settings";
import { notify } from "./ui/notifications";

export interface ShellStatus {
  registered: boolean;
  /** The entries start this executable. */
  current: boolean;
}

/** Make the Explorer entries match the setting (also repairs them after the app moved). */
export async function applyExplorerIntegration(reportErrors = false): Promise<ShellStatus | null> {
  try {
    return await invoke<ShellStatus>("shell_integration_set", { enable: settings.explorerContextMenu });
  } catch (e) {
    if (reportErrors) void notify({ severity: "error", message: `Could not change the Windows Explorer menu: ${errorMessage(e)}` });
    else console.warn("Explorer integration", e);
    return null;
  }
}

/** At startup. Dev and UI-test builds leave Explorer alone unless the setting is changed by hand. */
export function initExplorerIntegration() {
  if (import.meta.env.DEV || import.meta.env.VITE_TAARA_TEST === "1") return;
  void applyExplorerIntegration();
}

import { invoke, isTauri } from "@tauri-apps/api/core";
import { confirmOpenDatabaseChanges, flushPendingWrites, useWorkspaceStore } from "@/stores/workspaceStore";
import { flushGlobalSettings } from "../../../utils/globalSettings";
import { isRemotePath } from "./remote";
import { isSnapshot } from "./snapshot";
import { samePath } from "../../../utils/paths";

export async function openProject(path: string, options: { newWindow?: boolean; files?: string[] } = {}) {
  const state = useWorkspaceStore.getState();
  if (!isTauri() || isSnapshot || isRemotePath(path)) {
    if (isTauri() && options.newWindow && isRemotePath(path)) {
      await invoke("open_project_instance", { path });
      return true;
    }
    if (!await state.setProject(path)) throw new Error("无法打开项目目录");
    return false;
  }

  if (!options.newWindow && (!state.rootPath || !samePath(state.rootPath, path)) && !await confirmOpenDatabaseChanges()) return true;
  await flushPendingWrites();
  await flushGlobalSettings();
  if (options.newWindow) {
    await invoke("open_project_instance", { path });
    return true;
  }

  const { rootPath, leftTabs, rightTabs } = useWorkspaceStore.getState();
  const browserUrls = rootPath ? [] : [...new Set([...leftTabs, ...rightTabs]
    .flatMap(tab => tab.browser ? [tab.browser.url] : []))];
  const pid = await invoke<number | null>("switch_project_instance", {
    path, handoff: { browserUrls, files: options.files ?? [] },
    ...(rootPath && { previousPath: rootPath }),
  });
  return pid !== null;
}

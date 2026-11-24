import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useWorkspaceStore } from "@/stores/workspaceStore";

if (isTauri()) {
  const windowLabel = getCurrentWindow().label;
  const snapshot = (reason: string) => {
    const state = useWorkspaceStore.getState();
    const tabs = [...state.leftTabs, ...state.rightTabs];
    const memory = (performance as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
    }).memory;
    console.info("[memory]", {
      reason, window: windowLabel, leftTabs: state.leftTabs.length, rightTabs: state.rightTabs.length,
      browserTabs: tabs.filter(tab => tab.browser).length,
      contentChars: tabs.reduce((sum, tab) => sum + (tab.content?.length ?? 0), 0),
      domNodes: document.getElementsByTagName("*").length,
      heap: memory ? { usedBytes: memory.usedJSHeapSize, totalBytes: memory.totalJSHeapSize, limitBytes: memory.jsHeapSizeLimit } : null,
    });
  };
  // 仅保留标签标识，不让诊断订阅持有已关闭文件的内容。
  let previous = "";
  useWorkspaceStore.subscribe(state => {
    const key = JSON.stringify([state.leftTabs.map(tab => tab.id), state.rightTabs.map(tab => tab.id)]);
    if (key === previous) return;
    previous = key;
    snapshot("tabs-changed");
  });
  snapshot("startup");
  window.setInterval(() => snapshot("periodic"), 15_000);
}

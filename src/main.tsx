import "./utils/logging";
import React from "react";
import ReactDOM from "react-dom/client";
import { flushGlobalSettings, initializeGlobalSettings } from "./utils/globalSettings";
import { flushSettingsAutosaves } from "./utils/useSettingsAutosave";
import { flushUIState } from "./utils/uiPersistence";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { installFocusPolicy } from "./utils/focusPolicy";

installFocusPolicy();

let lastEventLoopCheck = performance.now();
window.setInterval(() => {
  const now = performance.now();
  const delay = now - lastEventLoopCheck - 1000;
  if (delay >= 1000) console.warn(`[ui] event loop delayed_ms=${delay.toFixed(0)}`);
  lastEventLoopCheck = now;
}, 1000);

// 应用的上下文菜单处理器运行后，再取消原生菜单。
document.addEventListener("contextmenu", event => event.preventDefault());

// 在应用处理器之后运行，保留已实现快捷键的行为。
window.addEventListener("keydown", event => {
  // 如果事件已经被应用内的组件（如编辑器、全局快捷键钩子）处理，则直接放行
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.target instanceof Element && event.target.closest(".xterm")) return;

  const key = event.key.toLowerCase();
  const command = event.ctrlKey || event.metaKey;

  if (isTauri() && event.altKey && !command && !event.shiftKey && key === "a") {
    event.preventDefault();
    void invoke("capture_start").catch(error => console.error("无法启动截图:", error));
  }

  const isFunctionKey = /^f(1[0-2]|[1-9])$/.test(key) && (!import.meta.env.APP_DEBUG || key !== "f12");

  // 2. 拦截带有 Ctrl/Cmd 的组合键，但放行系统原生文本编辑键 (A, C, V, X, Z, Y)
  // 防止触发浏览器的 Ctrl+P(打印), Ctrl+S(保存网页), Ctrl+O(打开文件), Ctrl+T(新标签页) 等
  const isUnhandledCommand = command && !["a", "c", "v", "x", "z", "y"].includes(key);

  // 3. 拦截 Alt + 导航键，防止触发浏览器历史记录前进/后退
  const isBrowserNavigation = event.altKey && ["arrowleft", "arrowright", "home", "end"].includes(key);

  if (isFunctionKey || isUnhandledCommand || isBrowserNavigation) {
    event.preventDefault();
  }
});

async function boot() {
  // 导入使用同步持久化的 Store 之前，先填充共享缓存。
  await initializeGlobalSettings();
  if (isTauri() && new URLSearchParams(window.location.search).get("speech") === "global") {
    const { GlobalSpeechInput } = await import("./components/GlobalSpeechInput");
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().onCloseRequested(event => {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent("nexusdesk-speech-close"));
    });
    document.body.classList.add("global-speech-input");
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<GlobalSpeechInput />);
    return;
  }
  const [{ default: App }, { useWorkspaceStore }, { useTerminalStore }] = await Promise.all([
    import("./App"), import("./stores/workspaceStore"),
    import("./stores/terminalStore"),
  ]);
  if (import.meta.env.APP_DEBUG) {
    // 诊断模块依赖工作区 Store，必须等全局配置加载后再初始化。
    await import("./utils/memoryDiagnostics");
  }
  window.addEventListener("global-settings-changed", () => {
    void useWorkspaceStore.persist?.rehydrate();
    void useTerminalStore.persist.rehydrate();
  });
  const snapshotUI = () => {
    window.dispatchEvent(new Event("nexusdesk-snapshot-ui"));
    flushUIState();
  };
  window.addEventListener("blur", () => { snapshotUI(); void flushGlobalSettings().catch(console.error); });
  window.addEventListener("pagehide", snapshotUI);
  if (isTauri()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    let closing = false;
    let closeReady = false;
    await getCurrentWindow().onCloseRequested(async event => {
      if (closeReady) return;
      event.preventDefault();
      if (closing) return;
      closing = true;
      let savingFiles = true;
      let stoppingMirror = false;
      try {
        snapshotUI();
        const { confirmOpenDatabaseChanges, flushPendingWrites } = await import("./stores/workspaceStore");
        if (!await confirmOpenDatabaseChanges()) return;
        await flushPendingWrites();
        savingFiles = false;
        await flushSettingsAutosaves();
        snapshotUI();
        await flushGlobalSettings();
        if (!new URLSearchParams(window.location.search).has("snapshot")) {
          stoppingMirror = true;
          await invoke("mirror_close_window");
        }
        closeReady = true;
        await getCurrentWindow().close();
      }
      catch (error) {
        closeReady = false;
        const { showError } = await import("./utils/dialogs");
        showError(`${savingFiles ? "文件保存失败，请先处理文件保存问题。" : stoppingMirror ? "安卓连接清理失败，请重试关闭窗口。" : "全局配置保存失败，请重试关闭窗口。"}\n${String(error)}`);
      } finally { closing = false; }
    });
  }
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode><App /></React.StrictMode>,
  );
}
void boot().catch(async error => {
  console.error("Cannot load global settings:", error);
  document.getElementById("root")!.textContent = `无法加载全局配置，请重启重试。\n${String(error)}`;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().show();
});


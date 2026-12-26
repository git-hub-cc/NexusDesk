import "./utils/logging";
import React from "react";
import ReactDOM from "react-dom/client";
import { AppDialog } from "./components/AppDialog";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { flushGlobalSettings, initializeGlobalSettings, settingsStorage } from "./utils/globalSettings";
import { flushSettingsAutosaves } from "./utils/useSettingsAutosave";
import { flushUIState } from "./utils/uiPersistence";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { installFocusPolicy } from "./utils/focusPolicy";
import { installRestartListener, requestApplicationRestart, setRestartPreparation } from "./utils/applicationRestart";
import { showError } from "./utils/dialogs";
import type { AndroidAppWindowTarget } from "./components/editor/android/AndroidMirrorPanel";

installFocusPolicy();

if (import.meta.env.APP_DEBUG) {
  let lastEventLoopCheck = performance.now();
  window.setInterval(() => {
    const now = performance.now();
    const delay = now - lastEventLoopCheck - 1000;
    if (delay >= 1000) console.warn(`[ui] event loop delayed_ms=${delay.toFixed(0)}`);
    lastEventLoopCheck = now;
  }, 1000);
}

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
  window.addEventListener("keydown", event => {
    if (event.key !== "F12" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || settingsStorage.getItem("nexusdesk.debugMode") !== "true") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (isTauri()) void invoke("toggle_page_devtools").catch(error => console.error("无法切换页面调试工具:", error));
  }, true);
  window.addEventListener("global-settings-changed", () => {
    if (settingsStorage.getItem("nexusdesk.debugMode") === "true") return;
    void invoke("close_page_devtools").catch(error => console.error("无法关闭页面调试工具:", error));
  });
  const savedTheme = settingsStorage.getItem("nexusdesk.theme");
  if (["dark", "light", "ocean", "forest", "contrast"].includes(savedTheme ?? "")) document.documentElement.dataset.theme = savedTheme!;
  if (isTauri() && new URLSearchParams(window.location.search).has("android-app-window")) {
    try {
      const { AndroidMirrorPanel } = await import("./components/editor/android/AndroidMirrorPanel");
      await import("./App.css");
      const target = await invoke<AndroidAppWindowTarget>("android_app_window_target");
      const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
      root.render(
        <AppErrorBoundary><AndroidMirrorPanel active pane="left" secondary={target} /></AppErrorBoundary>,
      );
    } catch (reason) {
      await invoke("android_app_window_start_failed", { reason: String(reason) });
    }
    return;
  }
  if (isTauri() && new URLSearchParams(window.location.search).get("speech") === "global") {
    const { GlobalSpeechInput } = await import("./components/GlobalSpeechInput");
    await getCurrentWindow().onCloseRequested(event => {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent("nexusdesk-speech-close"));
    });
    document.body.classList.add("global-speech-input");
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<GlobalSpeechInput />);
    return;
  }
  if (isTauri()) {
    await installRestartListener();
  }
  const isSnapshot = new URLSearchParams(window.location.search).has("snapshot");
  if (isTauri() && !isSnapshot) {
    // 恢复标签之前回收上一轮 HTML 文档遗留的原生网页。
    const { initializeBrowserSession } = await import("./features/browser/utils/browserPool");
    let cleanup = await initializeBrowserSession();
    if (cleanup.blocked.length) {
      setRestartPreparation(async () => { await flushGlobalSettings(); return true; });
      const root = document.getElementById("root")!;
      const message = document.createElement("p");
      message.textContent = "旧网页尚未安全关闭，请重试清理或重启应用。";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "重试清理";
      const restart = document.createElement("button");
      restart.type = "button";
      restart.textContent = "重启应用";
      restart.onclick = async () => {
        restart.disabled = true;
        retry.disabled = true;
        try { await requestApplicationRestart(); }
        catch (error) { message.textContent = String(error); }
        finally { restart.disabled = false; retry.disabled = false; }
      };
      root.replaceChildren(message, retry, restart);
      await getCurrentWindow().show();
      await new Promise<void>(resolve => {
        retry.onclick = async () => {
          retry.disabled = true;
          try {
            cleanup = await initializeBrowserSession();
            if (!cleanup.blocked.length) { root.replaceChildren(); resolve(); }
          } catch (error) {
            console.error("旧网页清理失败:", error);
            message.textContent = "清理失败，请重试或重启应用。";
          } finally { retry.disabled = false; }
        };
      });
      setRestartPreparation(async () => false);
    }
  }
  const [{ default: App }, { useWorkspaceStore }, { useTerminalStore }] = await Promise.all([
    import("./App"), import("./stores/workspaceStore"),
    import("./stores/terminalStore"),
  ]);
  if (isTauri() && !isSnapshot) {
    const themeRoot = document.documentElement;
    let pendingTheme = Promise.resolve();
    const syncBrowserTheme = () => {
      const style = getComputedStyle(themeRoot);
      const hex = style.getPropertyValue("--ide-bg").trim();
      if (!/^#[0-9a-f]{6}$/i.test(hex)) return pendingTheme;
      const background = [1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16));
      const light = style.colorScheme === "light";
      pendingTheme = pendingTheme.then(() => invoke<void>("browser_set_theme", { background, light }))
        .catch(error => console.error("无法同步浏览器主题", error));
      return pendingTheme;
    };
    new MutationObserver(syncBrowserTheme).observe(themeRoot, { attributeFilter: ["data-theme"] });
    await syncBrowserTheme();
  }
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
    let closing = false;
    let closeReady = false;
    const prepareClose = async (): Promise<boolean> => {
      if (closing) return false;
      closing = true;
      let savingFiles = true;
      let stoppingMirror = false;
      try {
        snapshotUI();
        const { confirmOpenDatabaseChanges, flushPendingWrites } = await import("./stores/workspaceStore");
        if (!await confirmOpenDatabaseChanges()) return false;
        await flushPendingWrites();
        savingFiles = false;
        await flushSettingsAutosaves();
        snapshotUI();
        await flushGlobalSettings();
        if (!new URLSearchParams(window.location.search).has("snapshot")) {
          stoppingMirror = true;
          await invoke("mirror_close_window");
        }
        const path = useWorkspaceStore.getState().rootPath;
        if (path && !isSnapshot && getCurrentWindow().label === "main") {
          await invoke("remember_closed_project", { path }).catch(console.error);
        }
        return true;
      }
      catch (error) {
        closeReady = false;
        showError(`${savingFiles ? "文件保存失败，请先处理文件保存问题。" : stoppingMirror ? "安卓连接清理失败，请重试关闭窗口。" : "全局配置保存失败，请重试关闭窗口。"}\n${String(error)}`);
        return false;
      } finally { closing = false; }
    };
    setRestartPreparation(prepareClose);
    await getCurrentWindow().onCloseRequested(async event => {
      if (closeReady) return;
      event.preventDefault();
      if (await prepareClose()) {
        closeReady = true;
        try { await getCurrentWindow().close(); }
        catch (error) { closeReady = false; console.error("关闭窗口失败:", error); }
      }
    });
  }
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <AppDialog />
      <AppErrorBoundary><App /></AppErrorBoundary>
    </React.StrictMode>,
  );
}
void boot().catch(async error => {
  console.error("Cannot initialize application:", error);
  document.getElementById("root")!.textContent = `无法初始化应用，请重启重试。\n${String(error)}`;
  if (isTauri()) {
    await getCurrentWindow().show();
  }
});


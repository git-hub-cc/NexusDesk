import { useWorkspaceWatcher } from "@/hooks/useWorkspaceWatcher";
import { Workspace } from "@/components/layout/Workspace";
import { useShortcuts } from "@/hooks/useShortcuts";
import { useEditorFullscreen } from "@/hooks/useEditorFullscreen";
import { useFileDrop } from "@/hooks/useFileDrop";
import "./App.css";
import { useCallback, useState, useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { scheduleWindowReveal } from "@/utils/windowStartup";
import { SearchEverywhere } from "@/components/search/SearchEverywhere";
import { flushEditorContent, useWorkspaceStore } from "@/stores/workspaceStore";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { isImage, isTextFile, isVideo, isPreviewDocument } from "@/utils/assets";
import { findWorkspaceFile, openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { showError } from "@/utils/dialogs";
import { isRemotePath, remotePath } from "@/features/workspace/utils/remote";
import { useLayoutStore } from "@/stores/layoutStore";
import { dispatchMusicCli } from "@/features/music/utils/musicCli";
import { dispatchVideoCli } from "@/features/video/utils/videoCli";
import { listenDesktopCli } from "@/utils/desktopCli";
import { ScreenshotOcrStatus } from "@/components/layout/ScreenshotOcrStatus";

function App() {
  useEffect(() => listenDesktopCli(new Map([["music", dispatchMusicCli], ["video", dispatchVideoCli]])), []);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = useCallback(() => { setRecentOpen(false); setSearchOpen(true); }, []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const [recentOpen, setRecentOpen] = useState(false);
  const openRecent = useCallback(() => { setSearchOpen(false); setRecentOpen(true); }, []);
  useShortcuts(openSearch, openRecent);
  useWorkspaceWatcher();
  const { isDragging, error, dismissError } = useFileDrop();
  const setProject = useWorkspaceStore(state => state.setProject);
  const rootPath = useWorkspaceStore(state => state.rootPath);
  const tabsRestored = useWorkspaceStore(state => state.pinnedTabsRestored);
  const startup = useRef<Promise<void> | null>(null);
  const startupUrlOpened = useRef(false);
  const [startupReady, setStartupReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const workspaceReady = startupReady && (isSnapshot || !rootPath || tabsRestored);
  const { fullscreen, toggle } = useEditorFullscreen(workspaceReady);

  useEffect(() => {
    const flushAfterComposition = () => window.setTimeout(flushEditorContent, 0);
    window.addEventListener("blur", flushAfterComposition);
    return () => window.removeEventListener("blur", flushAfterComposition);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!startup.current) {
      const params = new URLSearchParams(window.location.search);
      const projectPath = params.get("project");
      // 在 StrictMode 重放副作用时复用初始化结果。
      startup.current = (async () => {
        const path = projectPath ?? (isTauri() ? await invoke<string | null>("startup_project") : null);
        if (!path) return;
        const restoringRemote = projectPath === null && isRemotePath(path);
        let opened: boolean;
        if (restoringRemote) {
          const controller = new AbortController();
          const workspace = useWorkspaceStore.getState();
          const layout = useLayoutStore.getState();
          let timer: number | undefined;
          try {
            opened = await Promise.race([
              setProject(path, { silent: true, signal: controller.signal }),
              new Promise<boolean>(resolve => {
                timer = window.setTimeout(() => {
                  controller.abort();
                  if (useWorkspaceStore.getState().rootPath === path) {
                    useWorkspaceStore.setState(workspace);
                    useLayoutStore.setState(layout);
                  }
                  resolve(false);
                }, 10_000);
              }),
            ]);
          } finally {
            window.clearTimeout(timer);
          }
        } else {
          opened = await setProject(path);
        }
        if (!opened) {
          if (restoringRemote) void invoke("close_remote", { id: remotePath(path).id }).catch(console.error);
          throw new Error(`无法打开项目：${path}`);
        }
        if (!isSnapshot && isTauri()) {
          const { browserUrls, files } = await invoke<{ browserUrls: string[]; files: string[] }>("startup_project_handoff");
          const state = useWorkspaceStore.getState();
          const projectRoot = state.rootPath ?? path;
          const openUrls = new Set([...state.leftTabs, ...state.rightTabs].map(tab => tab.browser?.url));
          for (const value of browserUrls) {
            const url = URL.parse(value);
            if (!url || !["http:", "https:"].includes(url.protocol) || openUrls.has(url.href)) continue;
            const id = `browser:${crypto.randomUUID()}`;
            state.openTab({
              id, path: id, title: url.hostname, browser: { root: projectRoot, url: url.href },
              suppressInitialDownloads: true,
            });
            openUrls.add(url.href);
          }
          const failures: string[] = [];
          for (const file of files) {
            try { await openWorkspaceFile(file); }
            catch (error) { failures.push(`${file}：${String(error)}`); }
          }
          if (failures.length) showError(failures.join("\n"));
        }
      })();
    }
    void startup.current.then(() => {
      if (!cancelled) setStartupReady(true);
    }, error => {
      if (cancelled) return;
      console.error("项目启动失败:", error);
      setStartupError(String(error));
      setStartupReady(true);
    });
    return () => { cancelled = true; };
  }, [setProject]);

  useEffect(() => {
    if (!startupReady || !isTauri()) return;
    return scheduleWindowReveal(() => {
      void getCurrentWindow().show().catch(error => console.error("Failed to show window:", error));
    });
  }, [startupReady]);

  useEffect(() => {
    if (!startupReady || !isTauri() || startupUrlOpened.current) return;
    startupUrlOpened.current = true;
    void invoke<string | null>("startup_url").then(url => {
      if (!url) return;
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) return;
      const id = `browser:${crypto.randomUUID()}`;
      useWorkspaceStore.getState().openTab({ id, path: id, title: parsed.hostname, browser: { root: rootPath ?? "", url: parsed.href } });
    }).catch(console.error);
  }, [rootPath, startupReady]);

  useEffect(() => {
    if (!startupReady || !isTauri() || isSnapshot) return;
    const currentWindow = getCurrentWindow();
    if (currentWindow.label !== "main") return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let pending = Promise.resolve();
    const openFiles = () => {
      pending = pending.then(async () => {
        if (disposed) return;
        const paths = await invoke<string[]>("take_open_files");
        for (const path of paths) {
          const media = (isImage(path) && !/\.svg$/i.test(path)) || isVideo(path);
          if (!media && !isTextFile(path) && !isPreviewDocument(path)) continue;
          const state = useWorkspaceStore.getState();
          const pane = state.focusedPane;
          const otherPane = pane === "left" ? "right" : "left";
          const currentTabs = pane === "left" ? state.leftTabs : state.rightTabs;
          const otherTabs = pane === "left" ? state.rightTabs : state.leftTabs;
          const existing = findWorkspaceFile(otherTabs, path);
          if (existing && !findWorkspaceFile(currentTabs, path)) {
            flushEditorContent();
            state.setActiveTab(existing.id, otherPane);
            continue;
          }
          try { await openWorkspaceFile(path); }
          catch (error) { showError(`打开文件失败：${path}：${String(error)}`); }
        }
      }).catch(error => showError(String(error)));
    };
    void currentWindow.listen("project-open-files", openFiles).then(stop => {
      if (disposed) { stop(); return; }
      unlisten = stop;
      openFiles();
    }).catch(error => {
      if (disposed) return;
      showError(String(error));
      openFiles();
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [startupReady]);

  return (
    <div className="flex flex-col h-screen w-screen min-w-[640px] overflow-hidden bg-ide-bg text-ide-fg">
      {recentOpen && <SearchEverywhere recent onClose={() => setRecentOpen(false)} />}
      {!isSnapshot && <ScreenshotOcrStatus />}
      {searchOpen && <SearchEverywhere onClose={closeSearch} />}
      <div className="flex-1 min-h-0 overflow-hidden">
        {workspaceReady && <Workspace key={rootPath} fullscreen={fullscreen} onToggleFullscreen={toggle} />}
        {startupReady && startupError && (
          <div className="flex h-full items-center justify-center bg-ide-bg p-8 text-ide-fg">
            <div role="alert" className="max-w-2xl rounded-sm border border-ide-danger bg-ide-panel-bg p-6 shadow-popover">
              <h1 className="text-ui-heading/7">项目启动失败</h1>
              <p className="mt-3 whitespace-pre-wrap break-all text-ui-sm/4 text-ide-text-secondary">{startupError}</p>
              <button className="mt-4 rounded-sm border border-ide-panel-border px-3 py-1.5 text-ui-sm/4 hover:bg-ide-hover" onClick={() => window.location.reload()}>
                重试
              </button>
            </div>
          </div>
        )}
      </div>
      {isDragging && (
        <div className="fixed inset-0 z-workspace-overlay pointer-events-none flex items-center justify-center border-2 border-ide-accent bg-ide-bg/80">
          <div className="rounded-sm border border-ide-accent bg-ide-bg px-8 py-6 text-center" role="status">
            <div className="text-ui-heading/7">松开以打开文件或目录</div>
            <div className="mt-2 text-ui-title text-ide-text-secondary">文件将在编辑器中打开，目录将作为项目打开</div>
          </div>
        </div>
      )}
      {error && (
        <div role="alert" className="fixed bottom-4 right-4 z-workspace-overlay max-w-lg rounded-sm border border-ide-danger bg-ide-bg p-4 text-ui-title shadow-popover">
          <div className="mb-2 flex items-center justify-between gap-4">
            <span>打开失败</span>
            <button onClick={dismissError} aria-label="关闭错误提示">关闭</button>
          </div>
          <div className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{error}</div>
        </div>
      )}
    </div>
  );
}

export default App;

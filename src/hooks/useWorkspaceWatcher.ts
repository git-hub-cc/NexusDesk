import type { FileTreeEntry } from "@/features/files/utils/fileTree";
import { useEffect } from "react";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { listen } from "@tauri-apps/api/event";
import debounce from "lodash/debounce";
import { fsApi, gitApi } from "@/utils/api";
import { canReadAsText } from "@/utils/assets";
import { logTreeDiagnostic } from "@/features/files/utils/treeDiagnostics";
import { showMessage } from "@/utils/dialogs";
import { isNonLocalFilePath, isWithinPath, pathKey } from "@/utils/paths";
import { refreshOpenFiles, useWorkspaceStore, type FileRefreshMetadata, type Tab } from "@/stores/workspaceStore";

function isExternalTextTab(tab: Tab, root: string | null) {
  return !tab.browser && !tab.reverseTree && !tab.revision && tab.diff === undefined
    && !isNonLocalFilePath(tab.path) && canReadAsText(tab.path) && (!root || !isWithinPath(tab.path, root));
}

export function useWorkspaceWatcher() {
  useEffect(() => {
    if (isSnapshot) return;
    let disposed = false;
    let running = false;
    let listening = false;
    let degradedRoot: string | null = null;
    const pending = new Map<string, Set<string>>();
    const overflowRoots = new Set<string>();
    const refreshStatus = debounce(() => {
      const root = useWorkspaceStore.getState().rootPath;
      if (disposed || !root) return;
      gitApi.invalidateStatus(root);
      void useWorkspaceStore.getState().refreshTreeStatuses();
      window.dispatchEvent(new Event("workspace-status-refresh"));
    }, 500, { maxWait: 2000 });
    const normalize = (path: string) => {
      const value = path.replace(/\\/g, "/").replace(/\/+$/, "");
      return /^(?:[a-z]:|\/\/)/i.test(value) ? value.toLowerCase() : value;
    };
    const drain = async () => {
      if (running) return;
      running = true;
      try {
        while (!disposed && pending.size) {
          const [root, changed] = pending.entries().next().value!;
          pending.delete(root);
          const state = useWorkspaceStore.getState();
          if (state.rootPath !== root) continue;
          const overflow = overflowRoots.delete(root);
          const paths = overflow ? [root] : [...changed];
          try {
            const externalPaths = await refreshOpenFiles(paths);
            if (disposed || useWorkspaceStore.getState().rootPath !== root) continue;
            if (!overflow && paths.length && !externalPaths.length) continue;
            const affected = new Set((overflow ? [root] : externalPaths).map(normalize));
            const parents = new Set([...affected].map(path => path.slice(0, path.lastIndexOf("/"))));
            const loaded = new Set<string>([root]);
            const walk = (nodes: FileTreeEntry[]) => nodes.forEach(node => {
              if (!node.isLeaf && Array.isArray(node.children)) { loaded.add(node.id); walk(node.children); }
            });
            walk(state.fileTreeData);
            const directories = [...loaded].filter(directory => {
              let candidate = normalize(directory);
              if (!externalPaths.length || parents.has(candidate)) return true;
              while (candidate) {
                if (affected.has(candidate)) return true;
                const separator = candidate.lastIndexOf("/");
                if (separator < 0) break;
                candidate = candidate.slice(0, separator);
              }
              return false;
            });
            for (let offset = 0; offset < directories.length; offset += 4) {
              if (disposed || useWorkspaceStore.getState().rootPath !== root) break;
              await Promise.all(directories.slice(offset, offset + 4).map(path => state.loadDirectory(path, false, true, true)));
            }
            if (disposed || useWorkspaceStore.getState().rootPath !== root) continue;
            const rulesChanged = externalPaths.some(path => /(?:^|[/\\])(?:\.gitignore|watch\.json)$/.test(path));
            const changed = await fsApi.syncProjectIndex(root, overflow || rulesChanged ? undefined : externalPaths);
            if (changed !== false && !disposed && useWorkspaceStore.getState().rootPath === root) await state.fetchLogicalTree();
          } catch (error) { console.error(error); }
        }
      } finally { running = false; }
    };
    const flush = debounce(() => { void drain(); }, 300, { maxWait: 1000 });
    const subscription = listen<{ root: string; paths: string[]; overflow?: boolean }>("workspace-changed", ({ payload }) => {
      if (disposed || useWorkspaceStore.getState().rootPath !== payload.root) return;
      degradedRoot = payload.overflow ? payload.root : null;
      fsApi.invalidateTreeFiles(payload.paths);
      refreshStatus();
      if (payload.overflow) overflowRoots.add(payload.root);
      const paths = pending.get(payload.root) ?? new Set<string>();
      payload.paths.forEach(path => paths.add(path));
      pending.set(payload.root, paths);
      flush();
    }).then(unlisten => {
      listening = true;
      return unlisten;
    }).catch(error => {
      console.error("Cannot listen for workspace changes:", error);
    });

    const logicalTreeSub = listen("logical-tree-updated", () => {
      if (disposed) return;
      void useWorkspaceStore.getState().fetchLogicalTree();
    });
    const graphSub = listen("workspace-move-indexed", () => {
      if (!disposed) window.dispatchEvent(new Event("nexusdesk-graph-data-changed"));
    });
    const moveIndexFailureSub = listen<string>("workspace-move-index-failed", ({ payload }) => {
      if (!disposed) showMessage(payload, "文件已移动，工作区索引未能更新");
    });

    let refreshingDirectories = false;
    const refreshLocalDirectories = async () => {
      const state = useWorkspaceStore.getState();
      const root = state.rootPath;
      if (disposed || refreshingDirectories || !root || isNonLocalFilePath(root)) return;
      refreshingDirectories = true;
      try {
        const projectKey = pathKey(root);
        const openDirectories = state.projectTreeOpenState[projectKey]?.physical ?? {};
        const unique = new Map([[projectKey, root]]);
        for (const [path, open] of Object.entries(openDirectories)) {
          const key = pathKey(path);
          if (open && !unique.has(key) && isWithinPath(path, root)) unique.set(key, path);
        }
        const directories = [...unique.values()];
        logTreeDiagnostic("refresh-directories", { root, directories });
        for (const directory of directories) {
          if (disposed || useWorkspaceStore.getState().rootPath !== root) break;
          await state.loadDirectory(directory, false, true, true);
          logTreeDiagnostic("directory-refreshed", { root, directory });
        }
      } catch (error) { console.error(error); }
      finally { refreshingDirectories = false; }
    };

    let checkingProjectFiles = false;
    const checkProjectFiles = async (paths: string[]) => {
      if (checkingProjectFiles || !paths.length) return;
      checkingProjectFiles = true;
      try { await refreshOpenFiles(paths); }
      catch (error) { console.error(error); }
      finally { checkingProjectFiles = false; }
    };

    const externalChecks = new Map<string, () => void>();
    const externalMetadata = new Map<string, FileRefreshMetadata>();
    const checkExternalFile = (key: string, path: string) => {
      if (externalChecks.has(key)) return;
      const metadata = externalMetadata.get(key) ?? {};
      externalMetadata.set(key, metadata);
      const controller = new AbortController();
      const finish = () => {
        clearTimeout(timer);
        if (externalChecks.get(key) === cancel) externalChecks.delete(key);
      };
      const cancel = () => {
        controller.abort();
        finish();
      };
      const timer = setTimeout(() => {
        cancel();
        useWorkspaceStore.setState(state => {
          const mark = (tabs: Tab[]) => tabs.map(tab => pathKey(tab.path) === key && isExternalTextTab(tab, state.rootPath)
            ? { ...tab, autoRefreshTimedOut: true } : tab);
          return { leftTabs: mark(state.leftTabs), rightTabs: mark(state.rightTabs) };
        });
      }, 3000);
      externalChecks.set(key, cancel);
      void refreshOpenFiles([path], { signal: controller.signal, exact: true, metadata }).catch(console.error).finally(finish);
    };
    const stopWatchingTabs = useWorkspaceStore.subscribe((state, previous) => {
      if (state.rootPath !== previous.rootPath || state.watchedRootPath !== previous.watchedRootPath) degradedRoot = null;
      if (!externalMetadata.size || (state.rootPath === previous.rootPath
        && state.leftTabs === previous.leftTabs && state.rightTabs === previous.rightTabs)) return;
      const openPaths = new Set([...state.leftTabs, ...state.rightTabs]
        .filter(tab => !tab.autoRefreshTimedOut && isExternalTextTab(tab, state.rootPath)).map(tab => pathKey(tab.path)));
      for (const key of externalMetadata.keys()) {
        if (state.rootPath === previous.rootPath && openPaths.has(key)) continue;
        externalChecks.get(key)?.();
        externalMetadata.delete(key);
      }
    });
    const checkOpenFiles = (forceProjectCheck = false) => {
      if (disposed) return;
      const { rootPath, watchedRootPath, leftTabs, rightTabs } = useWorkspaceStore.getState();
      const root = rootPath && !isNonLocalFilePath(rootPath) ? rootPath : null;
      const tabs = [...leftTabs, ...rightTabs];
      if (root) {
        if (forceProjectCheck || !listening || watchedRootPath !== root || degradedRoot === root) {
          void checkProjectFiles([root]);
        } else {
          const rootKey = pathKey(root).replace(/\/$/, "");
          // 后端 watcher 跳过 Git 元数据、索引数据库和保存临时文件。
          const uncovered = tabs.filter(tab => isWithinPath(tab.path, root)).map(tab => tab.path).filter(path => {
            const relative = pathKey(path).slice(rootKey.length + 1);
            return /(?:^|\/)\.git(?:\/|$)|^\.nexus\/index\.db(?:-(?:wal|shm|journal))?$|(?:^|\/)\.nexusdesk-save-[^/]*$/.test(relative);
          });
          void checkProjectFiles(uncovered);
        }
      }
      const paths = new Map<string, string>();
      for (const tab of tabs) {
        if (!tab.autoRefreshTimedOut && isExternalTextTab(tab, root)) paths.set(pathKey(tab.path), tab.path);
      }
      for (const [key, path] of paths) checkExternalFile(key, path);
    };
    const openFileTimer = setInterval(checkOpenFiles, 2000);
    const onFocus = () => {
      logTreeDiagnostic("window-focus", { root: useWorkspaceStore.getState().rootPath });
      checkOpenFiles(true);
      void refreshLocalDirectories();
      refreshStatus();
      void useWorkspaceStore.getState().fetchLogicalTree();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      flush.cancel();
      refreshStatus.cancel();
      clearInterval(openFileTimer);
      stopWatchingTabs();
      for (const cancel of externalChecks.values()) cancel();
      externalMetadata.clear();
      overflowRoots.clear();
      pending.clear();
      window.removeEventListener("focus", onFocus);
      void subscription.then(unlisten => unlisten?.());
      void logicalTreeSub.then(unlisten => unlisten());
      void graphSub.then(unlisten => unlisten());
      void moveIndexFailureSub.then(unlisten => unlisten());
    };
  }, []);
}

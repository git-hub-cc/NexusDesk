import type { FileTreeEntry } from "@/utils/fileTree";
import { useEffect } from "react";
import { isSnapshot } from "@/utils/snapshot";
import { listen } from "@tauri-apps/api/event";
import debounce from "lodash/debounce";
import { fsApi, gitApi } from "@/utils/api";
import { refreshOpenFiles, useWorkspaceStore } from "@/stores/workspaceStore";

export function useWorkspaceWatcher() {
  useEffect(() => {
    if (isSnapshot) return;
    let disposed = false;
    let running = false;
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
            if (paths.length && !externalPaths.length) continue;
            const affected = new Set(externalPaths.map(normalize));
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
      fsApi.invalidateTreeFiles(payload.paths);
      refreshStatus();
      if (payload.overflow) overflowRoots.add(payload.root);
      const paths = pending.get(payload.root) ?? new Set<string>();
      payload.paths.forEach(path => paths.add(path));
      pending.set(payload.root, paths);
      flush();
    });

    const logicalTreeSub = listen("logical-tree-updated", () => {
      if (disposed) return;
      void useWorkspaceStore.getState().fetchLogicalTree();
    });
    const graphSub = listen("workspace-move-indexed", () => {
      if (!disposed) window.dispatchEvent(new Event("nexusdesk-graph-data-changed"));
    });

    let checkingOpenFiles = false;
    const checkOpenFiles = async () => {
      const root = useWorkspaceStore.getState().rootPath;
      if (disposed || checkingOpenFiles || !root || root.startsWith("sftp:")) return;
      checkingOpenFiles = true;
      try { await refreshOpenFiles([root]); }
      catch (error) { console.error(error); }
      finally { checkingOpenFiles = false; }
    };
    const openFileTimer = setInterval(() => { void checkOpenFiles(); }, 2000);
    const onFocus = () => {
      void checkOpenFiles();
      refreshStatus();
      void useWorkspaceStore.getState().fetchLogicalTree();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      flush.cancel();
      refreshStatus.cancel();
      clearInterval(openFileTimer);
      overflowRoots.clear();
      pending.clear();
      window.removeEventListener("focus", onFocus);
      void subscription.then(unlisten => unlisten());
      void logicalTreeSub.then(unlisten => unlisten());
      void graphSub.then(unlisten => unlisten());
    };
  }, []);
}

import type { TreeApi } from "react-arborist";
import type { FileTreeEntry } from "@/features/files/utils/fileTree";
import { useEffect, useLayoutEffect, type RefObject } from "react";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { normalizePath, pathKey } from "@/utils/paths";
import { logTreeDiagnostic, logTreeSnapshot, treeDiagnosticsEnabled } from "@/features/files/utils/treeDiagnostics";

const emptyOpenState: Record<string, boolean> = {};

export function useTreeOpenState(
  treeRef: RefObject<TreeApi<FileTreeEntry> | null>,
  rootPath: string | null,
  mode: "physical" | "logical",
  data: FileTreeEntry[],
) {
  const projectKey = rootPath && (mode === "physical" ? pathKey(rootPath) : normalizePath(rootPath));
  const openState = useWorkspaceStore(state =>
    (projectKey && state.projectTreeOpenState[projectKey]?.[mode]) || emptyOpenState);
  const loadDirectory = useWorkspaceStore(state => state.loadDirectory);

  useLayoutEffect(() => {
    logTreeSnapshot("commit", treeRef.current, rootPath, mode, openState);
  });

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const onFocus = () => {
      if (!treeDiagnosticsEnabled()) return;
      const snapshot = (event: string) => {
        const saved = (projectKey && useWorkspaceStore.getState().projectTreeOpenState[projectKey]?.[mode]) || emptyOpenState;
        logTreeSnapshot(event, treeRef.current, rootPath, mode, saved);
      };
      snapshot("focus");
      for (const delay of [0, 100, 500]) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          snapshot(`focus+${delay}ms`);
        }, delay);
        timers.add(timer);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      timers.forEach(clearTimeout);
    };
  }, [treeRef, rootPath, projectKey, mode]);

  // 仅设置初始可见性不会加载懒加载目录的子节点。
  // 每加载一层，此副作用便可访问下一层已保存的节点。
  useEffect(() => {
    if (!rootPath || mode !== "physical") return;
    const visit = (nodes: FileTreeEntry[]) => {
      for (const node of nodes) {
        if (!openState[pathKey(node.id)] || node.missing || !node.children) continue;
        if (node.directoryReadState !== "failed") void loadDirectory(node.id);
        visit(node.children);
      }
    };
    visit(data);
  }, [rootPath, mode, data, openState, loadDirectory]);

  return {
    initialOpenState: openState,
    onToggle: (id: string) => {
      if (!rootPath || !treeRef.current) return;
      const tree = treeRef.current;
      const open = tree.isOpen(id);
      if (treeDiagnosticsEnabled()) {
        logTreeDiagnostic("toggle", { root: rootPath, mode, id,
          open, stack: new Error().stack });
      }
      useWorkspaceStore.getState().setTreeNodeOpen(rootPath, mode, id, open);
      if (mode === "physical" && open) {
        const node = tree.get(id)?.data;
        if (node?.directoryReadState === "failed") void loadDirectory(node.id);
      }
    },
  };
}

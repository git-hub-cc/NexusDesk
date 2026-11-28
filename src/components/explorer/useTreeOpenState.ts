import type { TreeApi } from "react-arborist";
import type { FileTreeEntry } from "@/utils/fileTree";
import { useEffect, type RefObject } from "react";
import { useWorkspaceStore } from "@/stores/workspaceStore";

const emptyOpenState: Record<string, boolean> = {};

export function useTreeOpenState(
  treeRef: RefObject<TreeApi<FileTreeEntry> | null>,
  rootPath: string | null,
  mode: "physical" | "logical",
  data: FileTreeEntry[],
) {
  const projectKey = rootPath?.replace(/\\/g, "/").replace(/\/$/, "");
  const openState = useWorkspaceStore(state =>
    (projectKey && state.projectTreeOpenState[projectKey]?.[mode]) || emptyOpenState);
  const loadDirectory = useWorkspaceStore(state => state.loadDirectory);

  // 仅设置初始可见性不会加载懒加载目录的子节点。
  // 每加载一层，此副作用便可访问下一层已保存的节点。
  useEffect(() => {
    if (!rootPath) return;
    const visit = (nodes: FileTreeEntry[], category?: string) => {
      for (const node of nodes) {
        const id = category ? `${category}:${node.id}` : node.id;
        if (!openState[id] || node.missing || !node.children) continue;
        if (mode === "physical" || category) void loadDirectory(node.id, mode === "logical");
        visit(node.children, mode === "logical" ? category ?? node.id : undefined);
      }
    };
    visit(data);
  }, [rootPath, mode, data, openState, loadDirectory]);

  return {
    initialOpenState: openState,
    onToggle: (id: string) => {
      if (!rootPath || !treeRef.current) return;
      useWorkspaceStore.getState().setTreeNodeOpen(rootPath, mode, id, treeRef.current.isOpen(id));
    },
  };
}

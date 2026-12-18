import type { TreeApi } from "react-arborist";
import type { FileTreeEntry } from "./fileTree";

export function treeDiagnosticsEnabled() {
  if (import.meta.env.APP_DEBUG) return true;
  try { return localStorage.getItem("nexusdesk.debug.tree") === "true"; }
  catch { return false; }
}

export function logTreeDiagnostic(event: string, details: Record<string, unknown>) {
  if (treeDiagnosticsEnabled()) console.debug("[tree-diagnostics]", { event, at: performance.now(), ...details });
}

export function logTreeSnapshot(
  event: string,
  tree: TreeApi<FileTreeEntry> | null,
  root: string | null,
  mode: "physical" | "logical",
  saved: Record<string, boolean>,
) {
  if (!treeDiagnosticsEnabled() || !tree) return;
  const container = tree.listEl.current?.closest('[role="tree"]');
  const rows = Array.from(container?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
  // 同时记录数据中的可见节点和已提交的 DOM，区分真实展开与虚拟行错位。
  logTreeDiagnostic(event, {
    root, mode, filter: tree.props.searchTerm ?? "", focused: tree.focusedNode?.id,
    savedOpen: Object.keys(saved).filter(id => saved[id]), actualOpen: { ...tree.openState },
    visibleCount: tree.visibleNodes.length,
    visible: tree.visibleNodes.slice(0, 200).map(node => ({
      id: node.id, path: node.data.id, name: node.data.name, open: node.isOpen,
      parent: node.parent?.id, parentOpen: node.parent?.isOpen,
    })),
    renderedCount: rows.length,
    rendered: rows.slice(0, 200).map(row => ({
      path: row.querySelector<HTMLElement>("[data-tree-path]")?.dataset.treePath,
      text: row.textContent, expanded: row.getAttribute("aria-expanded"),
    })),
  });
}

import { isRecord } from "@/utils/jsonTypes";
import { readUI, writeUI } from "@/utils/uiPersistence";
import { useWorkspaceStore } from "@/stores/workspaceStore";
type PreviewPosition = { top: number; left: number };

function positionsForPane(pane: string) {
  return {
    get(id: string) {
      const root = useWorkspaceStore.getState().rootPath;
      if (!root) return undefined;
      const saved = readUI(root, `preview:${pane}:${id}`);
      if (!isRecord(saved)) return undefined;
      const { top, left } = saved;
      if (typeof top !== "number" || typeof left !== "number") return undefined;
      return [top, left].every(value => Number.isFinite(value) && value >= 0) ? { top, left } : undefined;
    },
    set(id: string, value: PreviewPosition) {
      const root = useWorkspaceStore.getState().rootPath;
      if (root) writeUI(root, `preview:${pane}:${id}`, value);
    },
  };
}

export const previewPositions = {
  left: positionsForPane("left"),
  right: positionsForPane("right"),
};

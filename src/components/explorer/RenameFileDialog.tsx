import type { RefObject } from "react";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import type { FileOperationHistory } from "@/features/files/utils/fileOperationHistory";
import { pathName } from "@/utils/paths";
import { CreateNameDialog, validateEntryName } from "./CreateNameDialog";

export function RenameFileDialog({ root, path, history, busy, validate, onClose, onIndexPending }: {
  root: string;
  path: string;
  history: FileOperationHistory;
  busy: RefObject<boolean>;
  validate?: (name: string) => string | undefined;
  onClose: () => void;
  onIndexPending: () => void;
}) {
  const initialName = pathName(path);
  return <CreateNameDialog title="重命名文件" description={`位置：${path}`} label="新名称"
    initialName={initialName} selectBasename validate={name => validateEntryName(name) ?? validate?.(name)}
    onCreate={async name => {
      if (name === initialName) return;
      if (busy.current) throw new Error("请等待当前操作完成");
      const state = useWorkspaceStore.getState();
      if (state.rootPath !== root) throw new Error("工作区已切换");
      busy.current = true;
      try {
        if (await state.renamePhysicalEntry(path, name, history) && useWorkspaceStore.getState().rootPath === root) {
          onIndexPending();
        }
      } finally {
        busy.current = false;
      }
    }}
    onClose={onClose} />;
}

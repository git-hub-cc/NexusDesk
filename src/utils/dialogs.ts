import { create } from "zustand";

interface DialogRequest {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  alternative?: { label: string; choose: () => void };
  resolve: (confirmed: boolean) => void;
}

export const useDialogStore = create<{ queue: DialogRequest[] }>(() => ({ queue: [] }));

export function confirmAction(description: string, options: { title: string; confirmLabel: string; cancelLabel: string }) {
  return new Promise<boolean>(resolve => {
    useDialogStore.setState(state => ({ queue: [...state.queue, { ...options, description, resolve }] }));
  });
}

export function showMessage(description: string, title: string) {
  useDialogStore.setState(state => ({ queue: [...state.queue, { title, description, resolve: () => {} }] }));
}

export function showError(description: string) {
  showMessage(description, "操作失败");
}

export function chooseSaveAction(description: string) {
  return new Promise<"save" | "discard" | "cancel">(resolve => {
    useDialogStore.setState(state => ({
      queue: [...state.queue, {
        title: "数据库有未保存的修改",
        description,
        confirmLabel: "保存",
        cancelLabel: "取消",
        alternative: { label: "放弃修改", choose: () => resolve("discard") },
        resolve: confirmed => resolve(confirmed ? "save" : "cancel"),
      }],
    }));
  });
}

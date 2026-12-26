import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { displayPath } from "@/utils/paths";
import { AlertTriangle, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Request = { title: string; description: string; paths: string[]; permanent?: boolean; confirmLabel?: string; notice?: boolean };

export function useDeleteConfirmation(project: string | null, restoreFocusFallback: () => HTMLElement | null) {
  const [request, setRequest] = useState<Request | null>(null);
  const resolve = useRef<((confirmed: boolean) => void) | null>(null);
  useEffect(() => {
    setRequest(null);
    return () => { resolve.current?.(false); resolve.current = null; };
  }, [project]);

  const finish = (confirmed: boolean) => {
    resolve.current?.(confirmed);
    resolve.current = null;
    setRequest(null);
  };
  const confirmDelete = (next: Request) => new Promise<boolean>(done => {
    resolve.current?.(false);
    resolve.current = done;
    setRequest(next);
  });
  const showDeletionBlocked = (description: string) => {
    void confirmDelete({ title: "目录被占用，无法删除", description, paths: [], notice: true });
  };

  const confirmationDialog = request && (
    <Dialog.Root open onOpenChange={open => { if (!open) finish(false); }}>
      <DialogShell purpose="confirmation" className="outline-none" defaultAction={request.notice ? "acknowledge" : "confirm"}
        focusRequest={request} restoreFocusFallback={restoreFocusFallback}>
        <header className="flex items-center gap-3 px-5 pt-5">
          <span className="delete-confirm-icon">{request.notice ? <AlertTriangle size={20} className="text-ide-status-yellow" /> : <Trash2 size={20} />}</span>
          <Dialog.Title className="flex-1 font-medium text-ui-heading">{request.title}</Dialog.Title>
          <Dialog.Close data-dialog-action="close" aria-label={request.notice ? "关闭提示" : "取消删除"} className="rounded-sm ide-compact-icon-button text-ide-text-secondary hover:bg-ide-hover"><X size={14} /></Dialog.Close>
        </header>
        <div className="px-5 py-4">
          <Dialog.Description className="whitespace-pre-wrap break-words text-ui-sm/4 leading-6 text-ide-text-secondary">{request.description}</Dialog.Description>
          {request.paths.length > 0 && <ul aria-label="待删除项目" className="delete-confirm-list">
            {request.paths.map(path => <li key={path} className="px-3 py-2" title={displayPath(path)}>
              <p className="truncate text-ui-title">{path.split(/[/\\]/).pop() || path}</p>
              {/[\\/]/.test(path) && <p className="mt-1 break-all text-ui-sm/4 text-ide-text-muted">{displayPath(path)}</p>}
            </li>)}
          </ul>}
          {request.permanent && <p className="mt-3 text-ui-sm/4 text-ide-status-red">文件和文件夹内容将被永久删除，此操作无法撤销。</p>}
        </div>
        <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-5 py-3">
          <Dialog.Close data-dialog-action={request.notice ? "acknowledge" : "cancel"} className={request.notice ? "delete-confirm-action" : "ide-button ide-button-secondary rounded-sm px-4 py-1.5"}>{request.notice ? "知道了" : "取消"}</Dialog.Close>
          {!request.notice && <button type="button" data-dialog-action="confirm" className="delete-confirm-action" onClick={() => finish(true)}>{request.confirmLabel ?? (request.permanent ? "永久删除" : "删除分类")}</button>}
        </footer>
      </DialogShell>
    </Dialog.Root>
  );
  return { confirmDelete, showDeletionBlocked, confirmationDialog };
}

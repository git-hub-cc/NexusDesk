import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { AlertTriangle, X } from "lucide-react";
import { useDialogStore } from "@/utils/dialogs";

export function AppDialog() {
  const request = useDialogStore(state => state.queue[0]);
  if (!request) return null;
  const finish = (confirmed: boolean) => {
    useDialogStore.setState(state => ({ queue: state.queue.slice(1) }));
    request.resolve(confirmed);
  };
  return <Dialog.Root open onOpenChange={open => { if (!open) finish(false); }}>
    <DialogShell purpose="confirmation" defaultAction={request.defaultAction ?? "confirm"} focusRequest={request}>
      <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
        <Dialog.Title className="flex items-center gap-2 font-medium"><AlertTriangle size={14} className="text-ide-status-yellow" />{request.title}</Dialog.Title>
        <Dialog.Close data-dialog-action="close" aria-label="关闭提示" className="rounded-sm ide-compact-icon-button hover:bg-ide-hover"><X size={14} /></Dialog.Close>
      </header>
      <Dialog.Description tabIndex={-1} data-allow-text-selection className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-4 text-ide-text-primary select-text">{request.description}</Dialog.Description>
      <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-4 py-3">
        {request.cancelLabel && <button type="button" data-dialog-action="cancel" className="ide-button ide-button-secondary rounded-sm px-4 py-1.5" onClick={() => finish(false)}>{request.cancelLabel}</button>}
        {request.alternative && <button type="button" data-dialog-action="alternative" className="delete-confirm-action" onClick={() => {
          useDialogStore.setState(state => ({ queue: state.queue.slice(1) }));
          request.alternative?.choose();
        }}>{request.alternative.label}</button>}
        <button type="button" data-dialog-action="confirm" className={request.cancelLabel && !request.alternative ? "delete-confirm-action" : "rounded-sm ide-button ide-button-primary px-4 py-1.5"} onClick={() => finish(true)}>{request.confirmLabel ?? "知道了"}</button>
      </footer>
    </DialogShell>
  </Dialog.Root>;
}

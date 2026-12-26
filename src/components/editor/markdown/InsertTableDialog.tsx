import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { useId, useState, type FormEvent } from "react";
import { X } from "lucide-react";

interface InsertTableDialogProps {
  onClose: () => void;
  onInsert: (rows: number, cols: number) => void;
}

export function InsertTableDialog({ onClose, onInsert }: InsertTableDialogProps) {
  const id = useId();
  const [rows, setRows] = useState(3);
  const [cols, setCols] = useState(3);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onInsert(rows, cols);
    onClose();
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogShell>
        <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
          <Dialog.Title className="font-medium">插入表格</Dialog.Title>
          <Dialog.Close aria-label="取消" className="rounded-sm ide-compact-icon-button hover:bg-ide-hover"><X size={14} /></Dialog.Close>
        </header>
        <form onSubmit={submit} className="flex flex-col gap-4 p-4">
          <div className="flex gap-4">
            <div className="flex-1 flex flex-col gap-2">
              <label htmlFor={`${id}-rows`} className="text-ui-sm/4 text-ide-text-primary">行数</label>
              <input id={`${id}-rows`} type="number" min={1} max={100} value={rows} onChange={e => setRows(Number(e.target.value))} className="w-full rounded-sm ide-control px-3 py-2" />
            </div>
            <div className="flex-1 flex flex-col gap-2">
              <label htmlFor={`${id}-cols`} className="text-ui-sm/4 text-ide-text-primary">列数</label>
              <input id={`${id}-cols`} type="number" min={1} max={100} value={cols} onChange={e => setCols(Number(e.target.value))} className="w-full rounded-sm ide-control px-3 py-2" />
            </div>
          </div>
          <footer className="mt-2 flex justify-end gap-2">
            <Dialog.Close className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close>
            <button type="submit" className="ide-button ide-button-primary rounded-sm px-4 py-1.5">确定</button>
          </footer>
        </form>
      </DialogShell>
    </Dialog.Root>
  );
}

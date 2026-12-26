import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { useId, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";

interface CreateNameDialogProps {
  initialName?: string;
  selectBasename?: boolean;
  title: string;
  description: string;
  label: string;
  onClose: () => void;
  onCreate: (name: string) => Promise<void>;
  onAfterCreate?: () => void;
  validate?: (name: string) => string | undefined;
}

export function CreateNameDialog({ title, description, label, onClose, onCreate, onAfterCreate, validate, initialName = "", selectBasename = false }: CreateNameDialogProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const submitting = useRef(false);
  const created = useRef(false);
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current) return;
    const value = name.trim();
    const invalid = !value ? "请输入名称。" : validate?.(value);
    if (invalid) { setError(invalid); input.current?.focus(); return; }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onCreate(value);
      created.current = true;
      onClose();
    } catch (cause) {
      setError(`操作失败：${String(cause)}`);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !submitting.current) onClose(); }}>
      <DialogShell
        onOpenAutoFocus={event => {
          event.preventDefault();
          previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          input.current?.focus();
          const value = input.current?.value ?? "";
          const extensionStart = value.lastIndexOf(".");
          input.current?.setSelectionRange(0, selectBasename && extensionStart > 0 ? extensionStart : value.length);
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (previousFocus.current?.isConnected) previousFocus.current.focus();
          if (created.current) window.requestAnimationFrame(() => onAfterCreate?.());
        }}
        onEscapeKeyDown={event => { if (submitting.current) event.preventDefault(); }}>
        <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
          <Dialog.Title className="font-medium">{title}</Dialog.Title>
          <Dialog.Close disabled={busy} aria-label="取消新建" className="rounded-sm ide-compact-icon-button enabled:hover:bg-ide-hover disabled:opacity-40"><X size={14} /></Dialog.Close>
        </header>
        <form onSubmit={event => void submit(event)} className="flex flex-col gap-3 p-4" aria-busy={busy}>
          <Dialog.Description className="break-all text-ui-sm/4 text-ide-text-secondary">{description}</Dialog.Description>
          <label htmlFor={id} className="text-ui-sm/4">{label}</label>
          <input ref={input} id={id} value={name} disabled={busy} autoComplete="off" spellCheck={false}
            aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined}
            onChange={event => { setName(event.target.value); setError(""); }}
            onKeyDown={event => { if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault(); }}
            className="w-full ide-control rounded-sm px-3 py-2" />
          {error && <p id={`${id}-error`} role="alert" className="break-words text-ui-sm/4 text-ide-status-red">{error}</p>}
          <footer className="mt-2 flex justify-end gap-2">
            <Dialog.Close disabled={busy} className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close>
            <button type="submit" disabled={busy || !name.trim()} className="rounded-sm ide-button ide-button-primary px-4 py-1.5">{busy ? "正在处理…" : "确定"}</button>
          </footer>
        </form>
      </DialogShell>
    </Dialog.Root>
  );
}

export function validateEntryName(name: string) {
  // eslint-disable-next-line no-control-regex -- 显式检测控制字符或 ASCII 范围，保留输入校验语义。
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    return "名称不能包含路径分隔符、保留名称或非法字符，也不能以点结尾。";
  }
}

import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { KeyRound, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { confirmAction } from "@/utils/dialogs";

type PasswordStats = { sites: number; passwords: number; updated_at: string | null };

export function BrowserPasswords({ onImported }: { onImported?: () => Promise<void> }) {
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [stats, setStats] = useState<PasswordStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);
  useEffect(() => {
    if (!opened) return;
    let disposed = false;
    setStatsLoading(true);
    void invoke<PasswordStats>("browser_password_stats")
      .then(value => { if (!disposed) setStats(value); })
      .catch(reason => { if (!disposed) setError(String(reason)); })
      .finally(() => { if (!disposed) setStatsLoading(false); });
    return () => { disposed = true; };
  }, [opened]);
  const run = async (kind: "import" | "export") => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setBusy(true); setMessage(""); setError("");
    try {
      const filters = [{ name: "Chrome 密码 CSV", extensions: ["csv"] }];
      if (kind === "import") {
        const file = await open({ title: "导入密码", multiple: false, directory: false, filters });
        if (!file || typeof file !== "string") return;
        const result = await invoke<{ imported: number; updated: number; skipped: number }>("browser_import_passwords", { file });
        setMessage(`已导入 ${result.imported} 条，更新 ${result.updated} 条，跳过 ${result.skipped} 条。`);
        await onImported?.();
        await new Promise<void>(resolve => {
          closeTimer.current = setTimeout(() => {
            closeTimer.current = null;
            resolve();
          }, 1800);
        });
        setOpened(false);
        setMessage("");
      } else {
        if (!await confirmAction("导出的 CSV 文件包含明文账号和密码，任何能读取该文件的人都能查看。是否继续？", { title: "导出密码", confirmLabel: "继续导出", cancelLabel: "取消", defaultAction: "cancel" })) return;
        const file = await save({ title: "导出密码", defaultPath: "NexusDesk Passwords.csv", filters });
        if (!file) return;
        const count = await invoke<number>("browser_export_passwords", { file });
        setMessage(`已导出 ${count} 条密码。`);
      }
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  return <Dialog.Root open={opened} onOpenChange={value => { if (!busy) { setOpened(value); setMessage(""); setError(""); } }}>
    <Dialog.Trigger asChild><button type="button" title="密码管理" aria-label="密码管理" className="rounded-sm p-1.5 text-ide-text-secondary hover:bg-ide-hover hover:text-ide-text-on-accent"><KeyRound size={14} /></button></Dialog.Trigger>
    <DialogShell onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onPointerDownOutside={event => { if (busy) event.preventDefault(); }}>
      <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
        <Dialog.Title>密码管理</Dialog.Title>
        <Dialog.Close disabled={busy} aria-label="关闭密码管理" className="rounded-sm ide-compact-icon-button enabled:hover:bg-ide-hover"><X size={14} /></Dialog.Close>
      </header>
      <div className="flex flex-col gap-4 p-4 text-ui-title">
        <Dialog.Description className="text-ide-text-secondary">导入 Chrome 密码管理工具导出的 CSV 文件，或将已保存的密码导出为兼容 Chrome 的 CSV。</Dialog.Description>
        <div className="grid grid-cols-3 gap-2 rounded-sm border border-ide-panel-border bg-ide-surface-active p-3 text-center">
          <div><strong className="block text-ui-heading text-ide-text-primary">{statsLoading ? "…" : stats?.sites ?? 0}</strong><span className="text-ui-sm/4 text-ide-text-secondary">保存的网站</span></div>
          <div><strong className="block text-ui-heading text-ide-text-primary">{statsLoading ? "…" : stats?.passwords ?? 0}</strong><span className="text-ui-sm/4 text-ide-text-secondary">保存的密码</span></div>
          <div><strong className="block text-ui-sm/4 leading-4 text-ide-text-primary">{statsLoading ? "…" : stats?.updated_at ? <><span className="block">{new Date(stats.updated_at).toLocaleDateString()}</span><span className="block">{new Date(stats.updated_at).toLocaleTimeString()}</span></> : "暂无"}</strong><span className="text-ui-sm/4 text-ide-text-secondary">最新更新</span></div>
        </div>
        <p className="text-ui-sm/4 text-ide-text-secondary">按完整域名匹配登录信息，忽略路径和查询参数，支持先填账号再填密码；同一网站有多个账号时可选择账号。检测到登录表单消失后，会更新已有账号的密码和登录地址。密码在 Windows 本机加密保存。</p>
        <div className="flex gap-2">
          <button disabled={busy} onClick={() => void run("import")} className="ide-button ide-button-primary rounded-sm px-3 py-2">导入密码</button>
          <button disabled={busy} onClick={() => void run("export")} className="rounded-sm ide-button ide-button-secondary px-3 py-2">导出密码</button>
        </div>
        {busy && <p role="status" className="text-ui-sm/4 text-ide-text-secondary">正在处理…</p>}
        {message && <p role="status" className="text-ui-sm/4 text-ide-status-green">{message}</p>}
        {error && <p role="alert" className="break-all text-ui-sm/4 text-ide-status-red">{error}</p>}
      </div>
    </DialogShell>
  </Dialog.Root>;
}

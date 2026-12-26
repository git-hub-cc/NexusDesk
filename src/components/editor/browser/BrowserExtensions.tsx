import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ExternalLink, Puzzle, Settings, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

const STORE_URL = "https://chromewebstore.google.com/?hl=zh-CN";
const EDGE_STORE_URL = "https://microsoftedge.microsoft.com/addons/Microsoft-Edge-Extensions-Home";
interface ExtensionInfo { id: string; name: string; enabled: boolean; removable: boolean; options_url: string | null; popup_url: string | null }

export function BrowserExtensions({ getLabel, onOpenUrl, onInstalled, disabled = false, ready = true, failure, onOpenChange }: {
  getLabel: () => string;
  onOpenUrl: (url: string, newTab?: boolean) => Promise<void>;
  onInstalled: () => Promise<void>;
  disabled?: boolean;
  ready?: boolean;
  failure?: { message: string; retry: () => void };
  onOpenChange?: (opened: boolean) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const refreshRequest = useRef(0);
  const actionRequest = useRef(0);
  const latest = useRef({ getLabel, refresh: async () => {}, changeOpened: (_opened: boolean) => {} });
  const invalidateRequests = useCallback(() => {
    refreshRequest.current++;
    actionRequest.current++;
  }, []);
  const changeOpened = (value: boolean) => {
    setOpened(value);
    onOpenChange?.(value);
    if (!value) {
      invalidateRequests();
      setLoading(false);
      setActionPending(false);
    }
  };
  const refresh = async () => {
    const request = ++refreshRequest.current;
    setLoading(true);
    try {
      const extensions = await invoke<ExtensionInfo[]>("browser_list_extensions", { label: getLabel() });
      if (request === refreshRequest.current) setExtensions(extensions);
    } catch (reason) {
      if (request === refreshRequest.current) setError(String(reason));
    } finally {
      if (request === refreshRequest.current) setLoading(false);
    }
  };
  latest.current = { getLabel, refresh, changeOpened };
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ label: string }>).detail;
      if (detail.label !== latest.current.getLabel()) return;
      latest.current.changeOpened(true); setError(""); setMessage("");
    };
    window.addEventListener("nexusdesk-open-extensions", open);
    void getCurrentWindow().listen<{ label: string; source: string; state: string; message: string }>("browser-extension-install", event => {
      if (disposed || event.payload.label !== latest.current.getLabel()) return;
      const { state, message } = event.payload;
      latest.current.changeOpened(true); setBusy(state === "installing");
      setError(state === "failed" ? message : "");
      setMessage(state === "failed" ? "" : message);
      if (state === "completed") void latest.current.refresh();
    }).then(stop => { if (disposed) stop(); else unlisten = stop; }).catch(reason => { if (!disposed) setError(String(reason)); });
    return () => {
      disposed = true;
      invalidateRequests();
      unlisten?.();
      window.removeEventListener("nexusdesk-open-extensions", open);
    };
  }, [invalidateRequests]);
  useEffect(() => { if (opened && ready) void latest.current.refresh(); }, [opened, ready]);
  if (!navigator.userAgent.includes("Windows")) return null;
  const runAndClose = async (action: () => Promise<void>, lockDialog = false) => {
    const request = ++actionRequest.current;
    setActionPending(true);
    if (lockDialog) setBusy(true);
    setError("");
    try {
      await action();
      if (request === actionRequest.current) changeOpened(false);
    } catch (reason) {
      if (request === actionRequest.current) setError(String(reason));
    } finally {
      if (request === actionRequest.current) setActionPending(false);
      if (lockDialog) setBusy(false);
    }
  };
  const openPage = (extension: ExtensionInfo, page: "options" | "popup") => runAndClose(async () => {
    const url = await invoke<string>("browser_open_extension_page", { label: getLabel(), id: extension.id, page });
    await onOpenUrl(url, true);
  }, true);
  const remove = async (extension: ExtensionInfo) => {
    setBusy(true); setMessage(""); setError("");
    try {
      await invoke("browser_remove_extension", { label: getLabel(), id: extension.id });
      setMessage(`已删除“${extension.name}”。请刷新已打开的网页。`);
      await refresh();
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const actionsDisabled = busy || actionPending;
  return <Dialog.Root open={opened} onOpenChange={value => { if (!busy) { changeOpened(value); setError(""); setMessage(""); } }}>
    <Dialog.Trigger asChild><button type="button" title="浏览器扩展" aria-label="浏览器扩展" disabled={disabled} className="rounded-sm p-1.5 text-ide-text-secondary enabled:hover:bg-ide-hover enabled:hover:text-ide-text-on-accent disabled:opacity-40"><Puzzle size={14} /></button></Dialog.Trigger>
    <DialogShell wide onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onPointerDownOutside={event => { if (busy) event.preventDefault(); }}>
      <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
        <Dialog.Title>浏览器扩展管理</Dialog.Title>
        <Dialog.Close disabled={busy} aria-label="关闭扩展安装" className="rounded-sm ide-compact-icon-button enabled:hover:bg-ide-hover"><X size={14} /></Dialog.Close>
      </header>
      <div className="flex max-h-[75vh] flex-col gap-4 overflow-y-auto p-4 text-ui-title">
        <Dialog.Description className="text-ide-text-secondary">前往商店选择扩展。Chrome 商店点击“添加至 Chrome”，Microsoft Edge 扩展详情页点击“获取”即可安装。</Dialog.Description>
        <button type="button" disabled={actionsDisabled} onClick={() => void runAndClose(() => onOpenUrl(STORE_URL, true))} className="flex items-center justify-center gap-2 rounded-sm ide-button ide-button-secondary px-3 py-2"><ExternalLink size={14} />前往Chrome应用商店</button>
        <button type="button" disabled={actionsDisabled} onClick={() => void runAndClose(() => onOpenUrl(EDGE_STORE_URL, true))} className="flex items-center justify-center gap-2 rounded-sm ide-button ide-button-secondary px-3 py-2"><ExternalLink size={14} />前往Microsoft Edge扩展</button>
        <p className="text-ui-sm/4 text-ide-text-secondary">点击“设置”或“打开界面”可在新标签页中打开扩展页面。支持范围取决于 WebView2，部分 Chrome API 可能不可用。</p>
        {message && <button type="button" disabled={actionsDisabled} onClick={() => void runAndClose(onInstalled)} className="rounded-sm ide-button ide-button-secondary px-3 py-2">刷新当前网页</button>}
        {message && <p role="status" className="break-all text-ui-sm/4 text-ide-status-green">{message}</p>}
        {error && <p role="alert" className="break-all text-ui-sm/4 text-ide-status-red">{error}</p>}
        <section className="border-t border-ide-panel-border pt-3" aria-label="已安装扩展">
          <div className="mb-3 flex items-center justify-between"><h3>已安装扩展</h3><button type="button" disabled={actionsDisabled || loading || !ready} onClick={() => void refresh()} className="text-ui-sm/4 enabled:hover:text-ide-text-on-accent disabled:opacity-50">刷新列表</button></div>
          {failure ? <div className="flex items-center gap-3 text-ui-sm/4 text-ide-status-red">
            <p role="alert" className="break-words">{failure.message}</p>
            <button type="button" className="shrink-0 underline" disabled={actionsDisabled} onClick={failure.retry}>重试</button>
          </div> : loading || !ready ? <p role="status" className="text-ui-sm/4 text-ide-text-secondary">正在读取扩展…</p> : extensions.length === 0 ? <p className="text-ui-sm/4 text-ide-text-secondary">当前项目尚未安装扩展。</p> : <ul className="flex flex-col gap-2">
            {extensions.map(extension => <li key={extension.id} className="flex items-center gap-3 rounded-sm border border-ide-panel-border p-3">
              <div className="min-w-0 flex-1"><p className="break-words text-ide-text-on-accent">{extension.name}</p><p className="break-all text-ui-sm/4 text-ide-text-secondary">{extension.id}</p><p className="text-ui-sm/4 text-ide-text-secondary">{extension.enabled ? "已启用" : "已停用"}</p></div>
              {(extension.options_url || extension.popup_url) ? <button type="button" disabled={actionsDisabled || loading || !extension.enabled} onClick={() => void openPage(extension, extension.options_url ? "options" : "popup")} aria-label={`${extension.options_url ? "设置" : "打开界面"} ${extension.name}`} className="flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 enabled:hover:bg-ide-hover disabled:opacity-50"><Settings size={14} />{extension.options_url ? "设置" : "打开界面"}</button> : extension.removable && <span className="shrink-0 text-ui-sm/4 text-ide-text-secondary">无配置页</span>}
              {extension.removable
                ? <button type="button" disabled={actionsDisabled || loading || !ready} onClick={() => void remove(extension)} aria-label={`删除 ${extension.name}`} className="flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-ide-status-red enabled:hover:bg-ide-hover disabled:opacity-50"><Trash2 size={14} />删除</button>
                : <span className="shrink-0 text-ui-sm/4 text-ide-text-secondary" title="WebView2 内置扩展，不支持删除">内置扩展</span>}
            </li>)}
          </ul>}
        </section>
      </div>
    </DialogShell>
  </Dialog.Root>;
}

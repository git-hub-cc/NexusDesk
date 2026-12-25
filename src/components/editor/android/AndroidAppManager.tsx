import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Minus, Play, RefreshCw, Search, Square, Trash2 } from "lucide-react";

type AndroidApp = { package_name: string; apk_path: string | null; system: boolean; enabled: boolean };

export function AndroidAppManager({ serial, visible, onMinimize }: { serial: string; visible: boolean; onMinimize: () => void }) {
  const [apps, setApps] = useState<AndroidApp[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "user" | "system">("user");
  const [selected, setSelected] = useState<AndroidApp | null>(null);
  const [loading, setLoading] = useState(true);
  const [listCurrent, setListCurrent] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const listRequest = useRef(0);
  const refreshNeeded = useRef(true);

  const load = useCallback(async () => {
    const request = ++listRequest.current;
    setListCurrent(false);
    setLoading(true); setError("");
    try {
      const result = await invoke<AndroidApp[]>("android_list_apps", { serial });
      if (request !== listRequest.current) return;
      setApps(result);
      setSelected(current => result.find(app => app.package_name === current?.package_name) ?? null);
      setListCurrent(true);
    } catch (reason) {
      if (request === listRequest.current) setError(String(reason));
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }, [serial]);

  useEffect(() => {
    if (!visible) {
      refreshNeeded.current = true;
      ++listRequest.current;
      setListCurrent(false);
    } else if (!busy && refreshNeeded.current) {
      refreshNeeded.current = false;
      void load();
    }
  }, [busy, load, visible]);

  const visibleApps = useMemo(() => apps.filter(app => {
    const matchesFilter = filter === "all" || (filter === "system" ? app.system : !app.system);
    return matchesFilter && `${app.package_name} ${app.apk_path ?? ""}`.toLowerCase().includes(query.trim().toLowerCase());
  }), [apps, filter, query]);

  const canOperate = visible && listCurrent && !busy;
  const run = async (action: "launch" | "stop" | "uninstall", target = selected) => {
    if (!target || !canOperate) return;
    if (action === "uninstall" && (target.system || !window.confirm(`确定卸载 ${target.package_name} 吗？这会从当前用户移除应用及其数据。`))) return;
    setBusy(action); setError(""); setMessage("");
    try {
      const command = action === "launch" ? "android_launch_app" : action === "stop" ? "android_force_stop_app" : "android_uninstall_app";
      await invoke(command, { serial, package: target.package_name });
      setMessage(action === "launch" ? "应用已启动" : action === "stop" ? "应用已停止" : "应用已卸载");
      if (action === "uninstall") {
        setSelected(null);
        refreshNeeded.current = true;
      }
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(""); }
  };

  return <aside aria-label="应用管理" className="android-mirror-sidebar flex h-full flex-col border-l border-ide-panel-border bg-ide-bg text-ui-sm/4">
    <header className="flex items-center gap-2 border-b border-ide-panel-border p-2">
      <span className="font-medium">应用管理</span>
      <div className="android-toolbar-actions">
        <button type="button" title="刷新应用" aria-label="刷新应用" data-allow-keyboard-focus tabIndex={0} disabled={loading || !!busy} onClick={() => void load()}>
          <RefreshCw size={14} className={loading ? "motion-safe:animate-spin" : undefined} aria-hidden="true" />
        </button>
        <button type="button" title="最小化应用管理" aria-label="最小化应用管理" data-allow-keyboard-focus tabIndex={0} onClick={onMinimize}><Minus size={14} aria-hidden="true" /></button>
      </div>
    </header>
    <div className="flex gap-1 p-2"><div className="relative min-w-0 flex-1"><Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-ide-text-muted" /><input aria-label="搜索应用" className="ide-control w-full rounded-sm py-1 pl-7 pr-1" placeholder="搜索应用名称或包名" value={query} onChange={event => setQuery(event.target.value)} /></div><select aria-label="应用类型" className="ide-control rounded-sm p-1" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}><option value="user">用户应用</option><option value="system">系统应用</option><option value="all">全部应用</option></select></div>
    {error && <div role="alert" className="break-words p-2 text-ide-status-red">{error}</div>}
    <div className="min-h-0 flex-1 overflow-auto">{!loading && !visibleApps.length && <p className="p-3 text-ide-text-muted">没有匹配的应用</p>}{visibleApps.map(app => <button key={app.package_name} className={`flex w-full items-center gap-2 border-b border-ide-panel-border px-2 py-2 text-left ${selected?.package_name === app.package_name ? "bg-ide-selection text-ide-text-on-accent" : "hover:bg-ide-tree-hover"}`} onClick={() => setSelected(app)} onDoubleClick={() => { setSelected(app); void run("launch", app); }}><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-ide-panel-border text-ui-sm/4">APK</span><span className="min-w-0 flex-1"><span className="block truncate">{app.package_name}</span><span className="block truncate text-ui-xs text-ide-text-muted">{app.system ? "系统应用" : "用户应用"}{app.apk_path ? ` · ${app.apk_path}` : ""}</span></span></button>)}</div>
    <div className="flex gap-1 border-t border-ide-panel-border p-2">
      <button disabled={!selected || !canOperate} onClick={() => void run("launch")}><Play size={13} className="mr-1 inline" />启动</button>
      <button disabled={!selected || !canOperate} onClick={() => void run("stop")}><Square size={13} className="mr-1 inline" />停止</button>
      <button disabled={!selected || !canOperate || Boolean(selected?.system)} onClick={() => void run("uninstall")}><Trash2 size={13} className="mr-1 inline" />卸载</button>
    </div>
    <div role="status" className="border-t border-ide-panel-border p-2 text-ide-text-secondary">{busy ? "正在处理…" : loading ? "正在读取应用…" : message || `${visibleApps.length} 个应用`}</div>
  </aside>;
}


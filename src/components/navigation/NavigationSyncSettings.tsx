import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type FormEvent } from "react";
import { Cloud, LoaderCircle, Unplug } from "lucide-react";
import { settingsStorage } from "@/utils/globalSettings";
import {
  connectNavigationSync,
  disconnectNavigationSync,
  getNavigationSyncState,
  getCloudSyncSelection,
  initializeNavigationSync,
  subscribeNavigationSync,
  setCloudSyncSelection,
  type NavigationSyncProvider,
  type NavigationSyncState,
} from "./navigationSync";
import { SettingsPage } from "@/components/layout/SettingsPage";

const inputClass = "w-full min-w-0 rounded border border-ide-panel-border bg-ide-bg px-2 py-1.5 outline-none focus:border-ide-accent";

export function NavigationSyncSettings() {
  const [state, setState] = useState<NavigationSyncState>(getNavigationSyncState());
  const [provider, setProvider] = useState<NavigationSyncProvider>(getNavigationSyncState().provider);
  const [token, setToken] = useState("");
  const repoKey = `nexusdesk.navigation.${provider}Repo`;
  const [repo, setRepo] = useState(() => settingsStorage.getItem(repoKey) || "");
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(getCloudSyncSelection());
  const [credentials, setCredentials] = useState<Record<string, boolean>>({});
  const hasSavedToken = credentials[provider] === true;
  useEffect(() => { void invoke<Record<string, boolean>>("cloud_credentials").then(setCredentials).catch(console.error); }, [state.status]);

  useEffect(() => {
    setRepo(settingsStorage.getItem(`nexusdesk.navigation.${provider}Repo`) || "");
    setToken("");
  }, [provider]);

  useEffect(() => {
    const unsubscribe = subscribeNavigationSync(next => { setState(next); setProvider(next.provider); });
    void initializeNavigationSync();
    return () => { unsubscribe(); };
  }, []);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await connectNavigationSync(token, repo, provider);
      setToken("");
      setRepo(getNavigationSyncState().repo);
    } catch { /* 连接错误由同步服务发布。 */ }
    finally { setBusy(false); }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await disconnectNavigationSync();
      setRepo(settingsStorage.getItem(repoKey) || "");
      setToken("");
    } finally { setBusy(false); }
  };
  const changeProvider = (value: NavigationSyncProvider) => {
    setProvider(value);
    setRepo(settingsStorage.getItem(`nexusdesk.navigation.${value}Repo`) || "");
    setToken("");
  };

  const statusLabel = state.status === "connecting" ? "正在连接" : state.status === "syncing" ? "正在同步" : state.status === "connected" ? "已连接" : state.status === "conflict" ? "版本冲突" : state.status === "error" ? "同步失败" : "未连接";

  return <SettingsPage title="云同步" description="选择需要同步的内容，数据保存到你自己的私有代码仓库。不允许多用户使用同一个仓库。" onKeyDown={event => event.stopPropagation()}>
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex items-center gap-2 text-ide-text-primary"><Cloud size={16} /><span>{statusLabel}</span>{(state.status === "connecting" || state.status === "syncing") && <LoaderCircle size={14} className="animate-spin" />}</div>
      <fieldset className="grid gap-2 border-b border-ide-panel-border pb-4">
        <legend className="mb-2 font-medium">同步内容</legend>
        <label className="flex items-center gap-2"><input type="checkbox" checked={selection.myNavigation} onChange={event => { const next = { ...selection, myNavigation: event.target.checked }; setSelection(next); setCloudSyncSelection(next); }} />我的导航</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={selection.logicalPartitions} onChange={event => { const next = { ...selection, logicalPartitions: event.target.checked }; setSelection(next); setCloudSyncSelection(next); }} />逻辑分区</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={selection.graphPartitions} onChange={event => { const next = { ...selection, graphPartitions: event.target.checked }; setSelection(next); setCloudSyncSelection(next); }} />图谱分区</label>
      </fieldset>
      {state.status === "connected" || state.status === "syncing" || state.status === "conflict" ? <>
        <div className="rounded border border-ide-panel-border bg-ide-panel-bg p-3">
          <div className="font-medium">{state.provider} · {state.user}</div>
          <div className="mt-1 text-xs text-ide-text-secondary">仓库：{state.repo}</div>
          {state.lastSync && <div className="mt-1 text-xs text-ide-text-muted">最近同步：{new Date(state.lastSync).toLocaleString()}</div>}
        </div>
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={() => void disconnect()} className="flex items-center gap-2 rounded border border-ide-panel-border px-3 py-2 hover:bg-white/5 disabled:opacity-50"><Unplug size={14} />断开连接</button>
        </div>
        <p className="text-xs text-ide-text-secondary">断开连接会保留此平台的 Token 和仓库配置，重启后不会自动重连。</p>
      </> : <form onSubmit={event => void connect(event)} className="flex flex-col gap-4">
        <label className="grid gap-1">同步平台<select className={inputClass} value={provider} disabled={busy || state.status === "connecting"} onChange={event => changeProvider(event.target.value as NavigationSyncProvider)}><option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="gitee">Gitee</option></select></label>
        <label className="grid gap-1">{provider === "github" ? "GitHub Personal Access Token" : provider === "gitlab" ? "GitLab Personal Access Token" : "Gitee Personal Access Token"}<input className={inputClass} type="password" required={!hasSavedToken} value={token} onChange={event => setToken(event.target.value)} placeholder={hasSavedToken ? "已保存 Token，留空沿用，输入新值可替换" : provider === "github" ? "ghp_..." : provider === "gitlab" ? "glpat-..." : "访问令牌"} autoComplete="new-password" /></label>
        <label className="grid gap-1">仓库名称（可选）<input className={inputClass} value={repo} onChange={event => setRepo(event.target.value)} placeholder={provider === "github" ? "默认创建 nexus-data 私有仓库" : "输入已有仓库 owner/repository"} spellCheck={false} /></label>
        <p className="text-xs text-ide-text-secondary">GitHub 支持自动创建私有仓库；GitLab 和 Gitee 请先创建仓库并授予读写权限。Token 保存在 NexusDesk 本机设置中。</p>
        <div><button type="submit" disabled={busy || state.status === "connecting" || (!token.trim() && !hasSavedToken)} className="flex items-center gap-2 rounded bg-ide-accent px-3 py-2 text-ide-text-on-accent disabled:opacity-50">{busy && <LoaderCircle size={14} className="animate-spin" />}连接 {provider === "github" ? "GitHub" : provider === "gitlab" ? "GitLab" : "Gitee"}</button></div>
      </form>}
      {state.logicalNotice && <p role="status" className="text-ide-status-yellow">{state.logicalNotice}</p>}
      {state.error && <p role="alert" className="break-all text-ide-status-red">{state.error}</p>}
      {state.status === "connected" && <p className="text-xs text-ide-text-muted">所选内容会在修改后自动同步；首次连接时本地和云端数据会合并。</p>}
    </div>
  </SettingsPage>;
}

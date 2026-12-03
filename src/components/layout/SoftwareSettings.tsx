import { Check, Download, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { softwareApi, type ManagedSoftware, type SoftwareStatus } from "@/utils/api";
import { flushGlobalSettings, settingsStorage } from "@/utils/globalSettings";
import { SettingsPage } from "./SettingsPage";

const CODEX_SOURCE_KEY = "nexusdesk.codex.launchSource";
const CODEX_ID = "OpenAI.Codex";

export function SoftwareSettings() {
  const [software, setSoftware] = useState<ManagedSoftware[]>([]);
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [sources, setSources] = useState<Record<string, SoftwareStatus["source"]>>({});
  const [codexLaunch, setCodexLaunch] = useState<SoftwareStatus["codexLaunch"]>();
  const [codexSource, setCodexSource] = useState(() => settingsStorage.getItem(CODEX_SOURCE_KEY) ?? "auto");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const items = await softwareApi.list();
      setSoftware(items);
      const results = await Promise.all(items.map(async item => {
        try {
          return { id: item.id, name: item.name, status: await softwareApi.status(item.id) };
        } catch (reason) {
          return { id: item.id, name: item.name, error: String(reason) };
        }
      }));
      const status: Record<string, boolean> = {};
      const nextSources: Record<string, SoftwareStatus["source"]> = {};
      for (const result of results) {
        if (result.status) {
          status[result.id] = result.status.installed;
          nextSources[result.id] = result.status.source;
        }
      }
      setInstalled(status);
      setSources(nextSources);
      setCodexLaunch(results.find(result => result.id === CODEX_ID)?.status?.codexLaunch);
      setSelectedIds(ids => ids.filter(id => status[id] !== true));
      const failures = results.filter(result => "error" in result);
      if (failures.length) {
        setError(failures.map(result => `${result.name} 状态查询失败：${"error" in result ? result.error : ""}`).join("；"));
      }
    } catch (reason) {
      setError(String(reason));
      throw reason;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh().catch(() => {}); }, [refresh]);

  const changeCodexSource = async (source: string) => {
    setCodexSource(source);
    setBusy(CODEX_ID);
    try {
      settingsStorage.setItem(CODEX_SOURCE_KEY, source);
      await flushGlobalSettings();
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  };

  const selected = software.filter(item => selectedIds.includes(item.id) && installed[item.id] === false);
  const controlsDisabled = busy !== null || loading;

  const run = async (items: ManagedSoftware[], action: "install" | "uninstall") => {
    if (controlsDisabled || !items.length) return;
    const actionLabel = action === "install" ? "安装" : "卸载";
    const completedIds = new Set<string>();
    const failures: string[] = [];
    setError("");
    setMessage("");
    try {
      for (const item of items) {
        setBusy(item.id);
        try {
          if (action === "install") await softwareApi.install(item.id);
          else await softwareApi.uninstall(item.id);
          completedIds.add(item.id);
        } catch (reason) {
          failures.push(`${item.name}${actionLabel}失败：${String(reason)}`);
        }
      }
      setSelectedIds(ids => ids.filter(id => !completedIds.has(id)));
      await refresh().catch(() => {});
      if (failures.length) {
        setError(current => [failures.join("；"), current].filter(Boolean).join("；"));
      }
      if (completedIds.size) {
        setMessage(items.length === 1
          ? `${items[0].name}${actionLabel}完成。`
          : `已安装 ${completedIds.size} 项软件。`);
      }
    } finally {
      setBusy(null);
    }
  };

  return <SettingsPage title="软件管理" description="管理随包软件及通过 winget 安装的软件。">
    <section className="space-y-4 text-sm">
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" disabled={controlsDisabled || !selected.length} onClick={() => void run(selected, "install")} className="inline-flex h-8 items-center justify-center gap-2 rounded border border-ide-panel-border px-3 text-ide-fg hover:bg-white/5 disabled:opacity-50">
        <Download size={15} aria-hidden="true" />安装所选软件
      </button>
      <button type="button" aria-label="刷新软件状态" title="刷新软件状态" disabled={controlsDisabled} onClick={() => void refresh().catch(() => {})} className="flex h-8 w-8 items-center justify-center rounded border border-ide-panel-border text-gray-400 hover:bg-white/5 hover:text-ide-fg disabled:opacity-50"><RefreshCw size={15} /></button>
    </div>
    <div className="divide-y divide-ide-panel-border border-y border-ide-panel-border">
      {software.map(item => <div key={item.id} className="flex min-w-0 items-center gap-3 py-3">
        <input
          type="checkbox"
          aria-label={`选择安装 ${item.name}`}
          checked={installed[item.id] === false && selectedIds.includes(item.id)}
          disabled={controlsDisabled || installed[item.id] !== false}
          onChange={event => {
            const { checked } = event.currentTarget;
            setSelectedIds(ids => checked ? [...ids, item.id] : ids.filter(id => id !== item.id));
          }}
          className="h-4 w-4 shrink-0 cursor-pointer accent-ide-accent disabled:cursor-default disabled:opacity-40"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{item.name}</span>
            {installed[item.id] && <span className="inline-flex items-center gap-1 text-xs text-green-400"><Check size={13} />已安装（{sources[item.id] === "bundled" ? "随包软件" : "winget"}）</span>}
          </div>
          <code className="break-all text-xs text-gray-500">{item.id}</code>
          {item.id === CODEX_ID && (codexLaunch || sources[item.id] === "bundled" || codexSource === "system") &&
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-2">
                默认启动来源
                <select value={codexSource} disabled={controlsDisabled}
                  onChange={event => void changeCodexSource(event.currentTarget.value)}
                  className="ide-control rounded border border-ide-panel-border px-2 py-1">
                  <option value="auto">优先使用随包版本</option>
                  <option value="system">使用系统版本</option>
                </select>
              </label>
              {!loading && <span className="text-gray-400">
                {codexLaunch
                  ? `当前使用${codexLaunch.source === "bundled" ? "随包版本" : "系统版本"}${codexLaunch.version ? ` ${codexLaunch.version}` : ""}`
                  : "未找到可启动的 Codex"}
              </span>}
            </div>}
        </div>
        <button type="button" disabled={controlsDisabled || installed[item.id] === undefined} onClick={() => void run([item], installed[item.id] ? "uninstall" : "install")} title={loading ? "正在读取软件状态" : installed[item.id] === undefined ? "软件状态未知，请刷新重试" : installed[item.id] ? "卸载" : "安装"} aria-label={loading ? `正在读取 ${item.name} 的状态` : installed[item.id] === undefined ? `${item.name} 状态未知` : `${installed[item.id] ? "卸载" : "安装"} ${item.name}`} className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-ide-panel-border text-gray-300 hover:bg-white/5 disabled:opacity-40">
          {loading || busy === item.id ? <LoaderCircle size={15} className="animate-spin" /> : installed[item.id] ? <Trash2 size={15} /> : <Download size={15} />}
        </button>
      </div>)}
      {loading && <div role="status" className="flex items-center justify-center gap-2 py-5 text-xs text-gray-500"><LoaderCircle size={14} className="animate-spin" />正在读取软件状态…</div>}
      {!loading && !software.length && !error && <div className="py-5 text-center text-xs text-gray-500">暂无可管理的软件</div>}
    </div>
    {message && <p role="status" className="text-xs text-green-400">{message}</p>}
    {error && <p role="alert" className="break-words text-xs text-red-400">{error}</p>}
    </section>
  </SettingsPage>;
}

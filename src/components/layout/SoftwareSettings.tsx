import { Check, Download, LoaderCircle, RefreshCw, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { softwareApi, type ManagedSoftware, type SoftwareInventory, type SoftwarePackage } from "@/utils/api";
import { flushGlobalSettings, settingsStorage } from "@/utils/globalSettings";
import { getOutdatedSoftwareMessage } from "@/utils/outdatedSoftware";
import { SettingsPage } from "./SettingsPage";

const CODEX_SOURCE_KEY = "nexusdesk.codex.launchSource";
const CODEX_ID = "OpenAI.Codex";
const TABS = [
  { id: "installed", label: "已安装" },
  { id: "search", label: "搜索软件" },
] as const;
const BUTTON = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-sm ide-button ide-button-secondary px-3";
const ICON_BUTTON = "flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border border-ide-panel-border text-ide-text-primary enabled:hover:bg-ide-hover disabled:opacity-40";

export function SoftwareSettings() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("installed");
  const [inventory, setInventory] = useState<SoftwareInventory>();
  const [codexSource, setCodexSource] = useState(() => settingsStorage.getItem(CODEX_SOURCE_KEY) ?? "auto");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SoftwarePackage[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [hasStore, setHasStore] = useState<boolean>();
  const [sourceError, setSourceError] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await softwareApi.inventory();
      setInventory(next);
      if (!next.listError) {
        setSelectedIds(ids => ids.filter(id => next.available.some(item => item.id === id)));
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  const checkSources = useCallback(async () => {
    setSourceError("");
    try {
      setHasStore(await softwareApi.hasStoreSource());
    } catch (reason) {
      setSourceError(String(reason));
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (tab === "search" && hasStore === undefined) void checkSources();
  }, [tab, hasStore, checkSources]);

  const changeCodexSource = async (source: string) => {
    setCodexSource(source);
    setBusy(CODEX_ID);
    setError("");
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

  const removeStore = async () => {
    setBusy("msstore");
    setSourceError("");
    try {
      await softwareApi.removeStoreSource();
      setHasStore(false);
      setMessage("已移除 Microsoft Store 源。");
      await refresh();
    } catch (reason) {
      setSourceError(String(reason));
    } finally {
      setBusy(null);
    }
  };

  const search = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (searching) return;
    setSearchError("");
    const keyword = query.trim();
    if (!keyword) {
      setResults(null);
      return;
    }
    setSearching(true);
    setResults(null);
    try {
      setResults(await softwareApi.search(keyword));
    } catch (reason) {
      setSearchError(String(reason));
    } finally {
      setSearching(false);
    }
  };

  const installed = inventory?.installed ?? [];
  const installedIds = new Set(installed.map(item => item.id.toLowerCase()));
  const available = inventory?.available ?? [];
  const selected = available.filter(item => selectedIds.includes(item.id));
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
          await softwareApi[action](item.id);
          completedIds.add(item.id);
        } catch (reason) {
          failures.push(`${item.name}${actionLabel}失败：${String(reason)}`);
        }
      }
      setSelectedIds(ids => ids.filter(id => !completedIds.has(id)));
      await refresh();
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

  const codexLaunch = inventory?.codexLaunch;
  const showRecommendations = results === null && !searching && !searchError;
  const searchItems = results ?? (showRecommendations ? available : []);

  return <SettingsPage title="软件管理" description="查看已安装的软件，或通过 WinGet 搜索并安装软件。">
    <section className="space-y-4 text-ui-title">
      <div className="flex items-center justify-between gap-2 border-b border-ide-panel-border">
        <div role="group" aria-label="软件管理视图" className="flex">
          {TABS.map(item => <button
            key={item.id}
            type="button"
            aria-pressed={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`min-w-28 border-b-2 px-4 py-2 ${tab === item.id ? "border-ide-accent bg-ide-tab-active-bg font-medium text-ide-text-on-accent" : "border-transparent text-ide-text-secondary hover:text-ide-fg"}`}
          >{item.label}</button>)}
        </div>
        {tab === "installed" && <button
          type="button"
          aria-label="刷新软件状态"
          title="刷新软件状态"
          disabled={controlsDisabled}
          onClick={() => { setError(""); void refresh(); }}
          className={`${ICON_BUTTON} mb-1`}
        ><RefreshCw size={14} aria-hidden="true" /></button>}
      </div>
      {tab === "installed" ? <div className="divide-y divide-ide-panel-border">
        {installed.map(item => <div key={item.id} className="flex min-w-0 items-center gap-3 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium">{item.name}</span>
              {item.builtIn && <span className="text-ui-sm/4 text-ide-text-muted">内置软件</span>}
              {item.bundled && <span className="text-ui-sm/4 text-ide-status-green">随包软件</span>}
            </div>
            <div className="flex flex-wrap gap-x-2 text-ui-sm/4 text-ide-text-muted">
              <code className="break-all">{item.id}</code>
              {item.version && <span>{item.version}</span>}
            </div>
            {getOutdatedSoftwareMessage(item.id, item.version) && <p className="mt-1 text-ui-sm/4 text-ide-status-red">
              {getOutdatedSoftwareMessage(item.id, item.version)}
            </p>}
            {item.id === CODEX_ID && (codexLaunch || item.bundled || codexSource === "system") && <div className="mt-2 flex flex-wrap items-center gap-2 text-ui-sm/4">
              <label className="flex items-center gap-2">
                默认启动来源
                <select value={codexSource} disabled={controlsDisabled}
                  onChange={event => void changeCodexSource(event.currentTarget.value)}
                  className="ide-control rounded-sm px-2 py-1">
                  <option value="auto">优先使用随包版本</option>
                  <option value="system">使用系统版本</option>
                </select>
              </label>
              {!loading && <span className="text-ide-text-secondary">
                {codexLaunch
                  ? `当前使用${codexLaunch.source === "bundled" ? "随包版本" : "系统版本"}${codexLaunch.version ? ` ${codexLaunch.version}` : ""}`
                  : "未找到可启动的 Codex"}
              </span>}
            </div>}
          </div>
          {!item.builtIn && <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => void run([item], "uninstall")}
            aria-label={`卸载 ${item.name}`}
            title="卸载"
            className={ICON_BUTTON}
          >{busy === item.id ? <LoaderCircle size={14} className="animate-spin" /> : <Trash2 size={14} />}</button>}
        </div>)}
        {loading && <p role="status" className="py-5 text-center text-ui-sm/4 text-ide-text-muted">正在读取软件状态…</p>}
        {!loading && inventory && !installed.length && !inventory.listError &&
          <p className="py-5 text-center text-ui-sm/4 text-ide-text-muted">暂无已安装的软件</p>}
      </div> : <>
        <form onSubmit={event => void search(event)} className="flex gap-2">
          <input
            aria-label="软件名称或包 ID"
            placeholder="输入软件名称或包 ID"
            value={query}
            disabled={searching}
            onChange={event => {
              const value = event.currentTarget.value;
              setQuery(value);
              if (!value.trim()) {
                setResults(null);
                setSearchError("");
              }
            }}
            className="ide-control h-8 min-w-0 flex-1 rounded-sm px-3"
          />
          <button type="submit" disabled={searching} className={BUTTON}>
            {searching ? <LoaderCircle size={14} className="animate-spin" /> : <Search size={14} />}搜索
          </button>
        </form>
        {hasStore && <button type="button" className={BUTTON} disabled={controlsDisabled} onClick={() => void removeStore()}>
          {busy === "msstore" && <LoaderCircle size={14} className="animate-spin" />}
          移除 Microsoft Store 源（管理员）
        </button>}
        {sourceError && <p role="alert" className="break-words text-ui-sm/4 text-ide-status-red">{sourceError}</p>}
        {showRecommendations && available.length > 0 && <div className="flex items-center justify-between gap-2">
          <span className="text-ide-text-secondary">常用软件</span>
          <button type="button" disabled={controlsDisabled || !selected.length} onClick={() => void run(selected, "install")} className={BUTTON}>
            <Download size={14} aria-hidden="true" />安装所选软件
          </button>
        </div>}
        {searching && <p role="status" className="py-5 text-center text-ui-sm/4 text-ide-text-muted">正在搜索软件…</p>}
        {searchError && <p role="alert" className="break-words text-ui-sm/4 text-ide-status-red">{searchError}</p>}
        {results?.length === 0 && <p className="py-5 text-center text-ui-sm/4 text-ide-text-muted">未找到匹配的软件</p>}
        {searchItems.length > 0 && <div className="divide-y divide-ide-panel-border border-y border-ide-panel-border">
          {searchItems.map(item => {
            const isInstalled = installedIds.has(item.id.toLowerCase());
            const outdatedMessage = getOutdatedSoftwareMessage(item.id,
              "version" in item && typeof item.version === "string" ? item.version : undefined);
            return <div key={item.id} className="flex min-w-0 items-center gap-3 py-3">
              {showRecommendations && <input
                type="checkbox"
                aria-label={`选择安装 ${item.name}`}
                checked={selectedIds.includes(item.id)}
                disabled={controlsDisabled}
                onChange={event => {
                  const { checked } = event.currentTarget;
                  setSelectedIds(ids => checked ? [...ids, item.id] : ids.filter(id => id !== item.id));
                }}
                className="h-4 w-4 shrink-0 accent-ide-accent"
              />}
              <div className="min-w-0 flex-1">
                <div className="font-medium">{item.name}</div>
                <div className="flex flex-wrap gap-x-2 text-ui-sm/4 text-ide-text-muted">
                  <code className="break-all">{item.id}</code>
                  {"version" in item && typeof item.version === "string" && <span>{item.version}</span>}
                </div>
                {outdatedMessage && <p className="mt-1 text-ui-sm/4 text-ide-status-red">{outdatedMessage}</p>}
              </div>
              {isInstalled ? <span className="inline-flex items-center gap-1 text-ui-sm/4 text-ide-status-green"><Check size={14} />已安装</span>
                : <button type="button" disabled={controlsDisabled} onClick={() => void run([item], "install")}
                  title="安装" aria-label={`安装 ${item.name}`} className={ICON_BUTTON}>
                  {busy === item.id ? <LoaderCircle size={14} className="animate-spin" /> : <Download size={14} />}
                </button>}
            </div>;
          })}
        </div>}
      </>}
      {message && <p role="status" className="text-ui-sm/4 text-ide-status-green">{message}</p>}
      {error && <p role="alert" className="break-words text-ui-sm/4 text-ide-status-red">{error}</p>}
      {inventory?.listError && <p role="alert" className="break-words text-ui-sm/4 text-ide-status-red">读取系统软件失败：{inventory.listError}</p>}
    </section>
  </SettingsPage>;
}

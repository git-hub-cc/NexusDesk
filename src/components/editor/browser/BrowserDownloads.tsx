import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Download, FolderOpen, X } from "lucide-react";

interface BrowserDownload {
  id: string; label: string; name: string; path: string;
  received: number; total: number | null; speed: number; connections: number;
  state: "downloading" | "completed" | "failed" | "cancelled";
  message: string; revision: number;
}

const DIRECTORY_REVEAL_WINDOW_MS = 5 * 60 * 1000;
const ACTIVE_DOWNLOAD_POLL_MS = 500;
const IDLE_DOWNLOAD_POLL_MS = 5000;
// 自动打开目录的状态必须跨组件实例共享，避免并发完成事件重复弹窗。
const autoRevealedDownloads = new Set<string>();
let lastAutoDirectoryRevealAt = 0;

export function downloadSize(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, bytes).toFixed(0)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export function mergeDownload(items: BrowserDownload[], next: BrowserDownload): BrowserDownload[] {
  const previous = items.find(item => item.id === next.id);
  if (previous && previous.revision >= next.revision) return items;
  return previous ? items.map(item => item.id === next.id ? next : item) : [next, ...items];
}

export function isFailedExtensionDownload(item: BrowserDownload): boolean {
  return item.state === "failed" && [item.name, item.path].some(value => /\.crx(?:$|[?#])/i.test(value));
}

type DownloadState = { items: BrowserDownload[]; syncError: string; revealError: string };
const emptyDownloadState: DownloadState = { items: [], syncError: "", revealError: "" };
const downloadSubscribers = new Set<(state: DownloadState) => void>();
let downloadState = emptyDownloadState;
let downloadSubscription: ReturnType<typeof startDownloadSubscription> | undefined;

function startDownloadSubscription() {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  let connecting: Promise<void> | undefined;
  let pending: Promise<void> | undefined;
  let timer: number | undefined;
  let checkDelay: number | undefined;
  let retryListenAt = 0;

  function publish(state: DownloadState) {
    if (disposed || state === downloadState) return;
    downloadState = state;
    for (const subscriber of downloadSubscribers) subscriber(state);
  }

  function merge(items: BrowserDownload[], next: BrowserDownload) {
    const updated = mergeDownload(items, next);
    if (updated === items || next.state !== "completed" || !next.path ||
      !items.some(item => item.id === next.id && item.state === "downloading")) return updated;
    const now = Date.now();
    if (!autoRevealedDownloads.has(next.id) && now - lastAutoDirectoryRevealAt >= DIRECTORY_REVEAL_WINDOW_MS) {
      autoRevealedDownloads.add(next.id);
      lastAutoDirectoryRevealAt = now;
      void revealItemInDir(next.path).catch(reason => publish({ ...downloadState, revealError: String(reason) }));
    }
    return updated;
  }

  function scheduleCheck() {
    const active = downloadState.items.some(item => item.state === "downloading");
    const degraded = !unlisten || Boolean(downloadState.syncError);
    const delay = disposed || (!degraded && !active) ? undefined
      : degraded && active ? ACTIVE_DOWNLOAD_POLL_MS : IDLE_DOWNLOAD_POLL_MS;
    if (delay === checkDelay) return;
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    checkDelay = delay;
    if (delay === undefined) return;
    // 订阅正常时每个窗口只低频核对活跃下载，补收漏掉的终态。
    timer = window.setTimeout(() => {
      timer = undefined;
      checkDelay = undefined;
      void synchronize();
    }, delay);
  }

  function connect(force: boolean) {
    if (connecting || unlisten || (!force && Date.now() < retryListenAt)) return connecting;
    connecting = getCurrentWindow().listen<BrowserDownload>("browser-download", ({ payload }) => {
      if (disposed) return;
      const items = merge(downloadState.items, payload);
      if (items === downloadState.items) return;
      publish({ ...downloadState, items });
      scheduleCheck();
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {
      retryListenAt = Date.now() + IDLE_DOWNLOAD_POLL_MS;
    }).finally(() => { connecting = undefined; });
    return connecting;
  }

  function synchronize(force = false) {
    if (pending || disposed) return pending;
    pending = (async () => {
      await connect(force);
      if (disposed) return;
      try {
        const snapshot = await invoke<BrowserDownload[]>("browser_downloads");
        if (!disposed) {
          const items = snapshot.reduce(merge, downloadState.items);
          if (items !== downloadState.items || downloadState.syncError) publish({ ...downloadState, items, syncError: "" });
        }
      } catch (reason) {
        publish({ ...downloadState, syncError: `无法读取下载进度：${String(reason)}` });
      }
    })().finally(() => {
      pending = undefined;
      scheduleCheck();
    });
    return pending;
  }

  const onFocus = () => { void synchronize(true); };
  window.addEventListener("focus", onFocus);
  return {
    synchronize,
    stop() {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      unlisten?.();
    },
  };
}

function subscribeDownloads(subscriber: (state: DownloadState) => void) {
  downloadSubscribers.add(subscriber);
  subscriber(downloadState);
  downloadSubscription ??= startDownloadSubscription();
  void downloadSubscription.synchronize();
  return () => {
    downloadSubscribers.delete(subscriber);
    if (!downloadSubscribers.size) {
      downloadSubscription?.stop();
      downloadSubscription = undefined;
      downloadState = emptyDownloadState;
    }
  };
}

export function BrowserDownloads({ labels }: { labels: string[] }) {
  const [{ items, syncError, revealError }, setDownloads] = useState(emptyDownloadState);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [error, setError] = useState("");
  const dismissTimers = useRef(new Map<string, number>());
  const [cancelling, setCancelling] = useState<string[]>([]);
  const close = async (item: BrowserDownload) => {
    if (cancelling.includes(item.id)) return;
    setCancelling(ids => [...ids, item.id]);
    try {
      if (item.state === "downloading") await invoke("browser_cancel_download", { id: item.id });
      setDismissed(ids => [...ids, item.id]);
    } catch (reason) { setError(`无法取消下载：${String(reason)}`); }
    finally { setCancelling(ids => ids.filter(id => id !== item.id)); }
  };
  useEffect(() => subscribeDownloads(setDownloads), []);
  useEffect(() => {
    for (const item of items) {
      if ((item.state === "completed" || item.state === "cancelled") && !dismissed.includes(item.id) && !dismissTimers.current.has(item.id)) {
        dismissTimers.current.set(item.id, window.setTimeout(() => {
          dismissTimers.current.delete(item.id);
          setDismissed(ids => ids.includes(item.id) ? ids : [...ids, item.id]);
        }, 1500));
      }
    }
  }, [items, dismissed]);
  useEffect(() => () => { dismissTimers.current.forEach(timer => window.clearTimeout(timer)); dismissTimers.current.clear(); }, []);
  const visible = items.filter(item => labels.includes(item.label) && !dismissed.includes(item.id));
  if (!visible.length && !error && !revealError && !syncError) return null;
  return <section aria-label="文件下载" className="max-h-48 shrink-0 overflow-y-auto border-b border-ide-panel-border bg-ide-tab-bg px-3 py-2 text-ui-sm/4 text-ide-text-primary">
    {(error || revealError) && <div role="status" className="mb-1 text-ide-status-red">{error || revealError}</div>}
    {syncError && <div role="status" className="mb-1 text-ide-status-red">{syncError}</div>}
    {visible.map(item => {
      const downloading = item.state === "downloading";
      const extensionFailed = isFailedExtensionDownload(item);
      const percent = item.total ? Math.min(100, Math.floor(item.received / item.total * 100)) : undefined;
      const remaining = item.total && item.speed > 0 ? Math.max(0, Math.ceil((item.total - item.received) / item.speed)) : undefined;
      return <div key={item.id} className="py-1.5">
        <div className="flex items-center gap-2">
          <Download size={14} className="shrink-0 text-ide-accent" />
          <span className="min-w-0 flex-1 truncate" title={item.path}>{item.name}</span>
          <span role="status" className={item.state === "failed" ? "text-ide-status-red" : "text-ide-text-secondary"}>{extensionFailed ? "扩展下载未完成，请使用 NexusDesk 扩展面板安装" : item.message}{downloading && item.connections > 1 ? ` · ${item.connections} 路并发` : ""}</span>
          {item.state === "completed" && <button type="button" title="打开所在文件夹" aria-label={`显示 ${item.name} 所在文件夹`} className="rounded-sm ide-compact-icon-button hover:bg-ide-hover" onClick={() => { void revealItemInDir(item.path).catch(reason => setError(String(reason))); }}><FolderOpen size={14} /></button>}
          <button type="button" disabled={cancelling.includes(item.id)} title={downloading ? "取消下载并关闭" : "关闭下载提示"} aria-label={`${downloading ? "取消下载并关闭" : "关闭下载提示"} ${item.name}`} className="rounded-sm ide-compact-icon-button enabled:hover:bg-ide-hover disabled:opacity-50" onClick={() => { void close(item); }}><X size={14} /></button>
        </div>
        <div role="progressbar" aria-label={`${item.name} 下载进度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={item.state === "completed" ? 100 : percent} aria-valuetext={item.state === "completed" ? "下载完成" : percent === undefined ? `已下载 ${downloadSize(item.received)}` : `${percent}%`}
          className="my-1.5 h-1 overflow-hidden rounded-sm bg-ide-selection-inactive">
          <div className={`h-full rounded-sm ${item.state === "failed" ? "bg-ide-danger" : "bg-ide-accent"} ${downloading && percent === undefined ? "animate-pulse" : ""}`} style={{ width: `${item.state === "completed" ? 100 : percent ?? 25}%` }} />
        </div>
        <div className="flex flex-wrap gap-x-3 text-ui-xs text-ide-text-muted">
          {extensionFailed && <button type="button" className="text-ide-accent hover:underline" onClick={() => window.dispatchEvent(new CustomEvent("nexusdesk-open-extensions", { detail: { label: item.label } }))}>使用 NexusDesk 扩展面板安装</button>}
          <span>{downloadSize(item.received)}{item.total ? ` / ${downloadSize(item.total)}` : " · 大小未知"}</span>
          {downloading && <><span>{percent === undefined ? "正在接收文件…" : `${percent}%`}</span><span>{downloadSize(item.speed)}/s</span>{remaining !== undefined && <span>剩余约 {remaining < 60 ? `${remaining} 秒` : `${Math.ceil(remaining / 60)} 分钟`}</span>}</>}
          {item.state === "completed" && <span className="truncate" title={item.path}>已保存至 {item.path}</span>}
        </div>
      </div>;
    })}
  </section>;
}

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw, X } from "lucide-react";

type AppKey = { package: string; user_id: number };
type RecentApp = AppKey & { name: string };
type OpenAppResult = "app_window" | "phone_screen" | "protected_app_window";
type Notice = { text: string; windowId?: string };

const appId = (app: AppKey) => `${app.user_id}:${app.package}`;

export function AndroidRecentApps({ serial, deviceReady, maxSize, onOpenWindow, onClose }: {
  serial: string;
  deviceReady: boolean;
  maxSize: number;
  onOpenWindow: () => void;
  onClose: () => void;
}) {
  const [apps, setApps] = useState<RecentApp[]>([]);
  const [windows, setWindows] = useState<AppKey[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const scan = useRef(0);
  const cancelLoad = useCallback(() => { ++scan.current; }, []);

  const load = useCallback(async () => {
    const request = ++scan.current;
    setLoading(true);
    setError("");
    try {
      const result = await invoke<RecentApp[]>("android_recent_apps", { serial });
      if (scan.current === request) setApps(result);
    } catch (reason) {
      if (scan.current === request) setError(String(reason));
    } finally {
      if (scan.current === request) setLoading(false);
    }
  }, [serial]);

  useEffect(() => {
    if (deviceReady) void load();
    return cancelLoad;
  }, [cancelLoad, deviceReady, load]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!deviceReady || busy) return;
    let active = true;
    let pending = false;
    const update = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await invoke<AppKey[]>("android_app_windows", { serial });
        if (active) setWindows(result);
      } catch (reason) {
        if (active) setError(String(reason));
      } finally {
        pending = false;
      }
    };
    void update();
    const timer = window.setInterval(() => void update(), 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [busy, deviceReady, serial]);

  const run = async (app: RecentApp, close = false) => {
    setBusy(appId(app));
    setError("");
    setNotice(null);
    try {
      const target = { serial, userId: app.user_id, package: app.package };
      const result = close
        ? await invoke<void>("android_close_app_window", target)
        : await invoke<OpenAppResult>("android_open_recent_app", { ...target, maxSize });
      setWindows(await invoke<AppKey[]>("android_app_windows", { serial }));
      if (result === "phone_screen") {
        setNotice({ text: "已在手机主屏打开。受保护的页面可能无法投屏显示。" });
      } else if (result === "protected_app_window") {
        setNotice({ text: "当前页面受保护，可能无法投屏显示。", windowId: appId(app) });
      } else if (result === "app_window") {
        setNotice({ text: "副屏窗口已打开", windowId: appId(app) });
      } else if (close) {
        setNotice({ text: "副屏已关闭" });
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy("");
    }
  };

  const openIds = new Set(windows.map(appId));
  const visibleNotice = notice && (!notice.windowId || openIds.has(notice.windowId));
  const recentIds = new Set(apps.map(appId));
  const rows = [
    ...apps,
    ...windows.filter(app => !recentIds.has(appId(app))).map(app => ({ ...app, name: app.package })),
  ];

  return <aside aria-label="最近任务" className="flex h-full w-96 max-w-[60%] shrink-0 flex-col border-l border-ide-panel-border bg-ide-bg text-ui-sm/4">
    <div className="flex items-center gap-2 border-b border-ide-panel-border p-2">
      <span className="flex-1 font-medium">最近任务</span>
      <button title="刷新最近任务" aria-label="刷新最近任务" disabled={!deviceReady || loading || Boolean(busy)} onClick={() => void load()}>
        <RefreshCw size={14} className={loading && deviceReady ? "animate-spin" : undefined} />
      </button>
      <button title="关闭最近任务" aria-label="关闭最近任务" onClick={onClose}><X size={14} /></button>
    </div>
    {error && <div role="alert" className="break-words p-2 text-ide-status-red">{error}</div>}
    {deviceReady && rows.length > 0 && <details className="border-b border-ide-panel-border p-2 text-ui-xs text-ide-text-secondary">
      <summary className="cursor-pointer">副屏控制快捷键</summary>
      <ul className="mt-1 space-y-1">
        <li><kbd>Ctrl</kbd> + 左键拖动，双指缩放或旋转</li>
        <li><kbd>Shift</kbd> + 左键拖动，双指纵向滑动</li>
        <li><kbd>Ctrl</kbd> + <kbd>Shift</kbd> + 左键拖动，双指横向滑动</li>
        <li><kbd>左 Alt</kbd> + <kbd>V</kbd>，粘贴电脑剪贴板文本</li>
        <li><kbd>F11</kbd> 切换全屏，<kbd>Esc</kbd> 退出全屏。全屏时保持电脑显示器常亮。</li>
      </ul>
    </details>}
    <ul className="min-h-0 flex-1 overflow-auto">
      {deviceReady && !loading && !error && rows.length === 0 && <li className="p-3 text-ide-text-muted">没有可见的最近任务</li>}
      {deviceReady && rows.map(app => {
        const key = appId(app);
        const open = openIds.has(key);
        const action = open ? "唤起窗口" : "打开副屏";
        return <li key={key} className="flex flex-wrap items-center gap-2 border-b border-ide-panel-border p-2">
          <div className="min-w-0 flex-1 basis-28">
            <div className="truncate font-medium" title={app.name}>{app.name}</div>
            <div className="truncate text-ui-xs text-ide-text-muted" title={app.package}>
              {app.user_id !== 0 ? `用户 ${app.user_id} · ` : ""}{app.package}
            </div>
          </div>
          <div className="flex flex-wrap gap-1">
            <button className="ide-control rounded-sm px-2 py-1" disabled={Boolean(busy)}
              onClick={() => {
                if (!open) onOpenWindow();
                void run(app);
              }}>{busy === key ? "正在处理…" : action}</button>
            {open && <button className="ide-control rounded-sm px-2 py-1" disabled={Boolean(busy)} onClick={() => void run(app, true)}>关闭副屏</button>}
          </div>
        </li>;
      })}
    </ul>
    <div role="status" className="border-t border-ide-panel-border p-2 text-ide-text-secondary">
      {deviceReady && visibleNotice && <div>{notice.text}</div>}
      <div>{!deviceReady ? "设备未连接" : loading ? "正在读取最近任务…" : `${apps.length} 个应用 · ${windows.length} 个副屏`}</div>
    </div>
  </aside>;
}

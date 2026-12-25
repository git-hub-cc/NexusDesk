import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Minus, RefreshCw } from "lucide-react";

type AppKey = { package: string; user_id: number };
type RecentApp = AppKey & { name: string; secondary_display_blocked: boolean };
type OpenAppResult = "app_window" | "phone_screen" | "blocked";
type Notice = { text: string; windowId?: string };

const appId = (app: AppKey) => `${app.user_id}:${app.package}`;

export function AndroidRecentApps({ serial, deviceReady, maxSize, visible, onOpenWindow, onMinimize }: {
  serial: string;
  deviceReady: boolean;
  maxSize: number;
  visible: boolean;
  onOpenWindow: () => void;
  onMinimize: () => void;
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
    if (visible && deviceReady) void load();
    return cancelLoad;
  }, [cancelLoad, deviceReady, load, visible]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!visible || !deviceReady || busy) return;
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
  }, [busy, deviceReady, serial, visible]);

  const run = async (app: RecentApp, close = false) => {
    if (!close && app.secondary_display_blocked) return;
    setBusy(appId(app));
    setError("");
    setNotice(null);
    try {
      const target = { serial, userId: app.user_id, package: app.package };
      const result = close
        ? await invoke<void>("android_close_app_window", target)
        : await invoke<OpenAppResult>("android_open_recent_app", { ...target, maxSize });
      if (result === "blocked") {
        setApps(current => current.map(item => appId(item) === appId(app)
          ? { ...item, secondary_display_blocked: true }
          : item));
      }
      setWindows(await invoke<AppKey[]>("android_app_windows", { serial }));
      if (result === "phone_screen") {
        setNotice({ text: "已在手机主屏打开。" });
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
    ...windows.filter(app => !recentIds.has(appId(app))).map(app => ({ ...app, name: app.package, secondary_display_blocked: false })),
  ];

  return <aside aria-label="最近任务" className="android-mirror-sidebar flex h-full flex-col border-l border-ide-panel-border bg-ide-bg text-ui-sm/4">
    <header className="flex items-center gap-2 border-b border-ide-panel-border p-2">
      <span className="font-medium">最近任务</span>
      <div className="android-toolbar-actions">
        <button type="button" title="刷新最近任务" aria-label="刷新最近任务" data-allow-keyboard-focus tabIndex={0} disabled={!deviceReady || loading || Boolean(busy)} onClick={() => void load()}>
          <RefreshCw size={14} className={loading && deviceReady ? "motion-safe:animate-spin" : undefined} aria-hidden="true" />
        </button>
        <button type="button" title="最小化最近任务" aria-label="最小化最近任务" data-allow-keyboard-focus tabIndex={0} onClick={onMinimize}><Minus size={14} aria-hidden="true" /></button>
      </div>
    </header>
    {error && <div role="alert" className="break-words p-2 text-ide-status-red">{error}</div>}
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
            {app.secondary_display_blocked && (
              <div className="mt-1 text-ui-xs text-ide-status-yellow">
                该应用受Android安全窗口保护（FLAG_SECURE）限制。
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {!app.secondary_display_blocked && <button className="ide-control rounded-sm px-2 py-1" disabled={Boolean(busy)}
              onClick={() => {
                if (!open) onOpenWindow();
                void run(app);
              }}>{busy === key ? "正在处理…" : action}</button>}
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

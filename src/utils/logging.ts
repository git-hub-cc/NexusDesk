import { invoke, isTauri } from "@tauri-apps/api/core";

let flushPendingLogs: () => Promise<void> = async () => {};

export function flushConsoleLogs() {
  return flushPendingLogs();
}

// 保留原生控制台输出，同时将长度受限的队列转发到磁盘。
if (isTauri()) {
  type Entry = { level: string; message: string };
  const queue: Entry[] = [];
  let pending: Promise<void> | undefined;
  let flushTimer: number | undefined;
  const originalError = console.error.bind(console);
  let lastLongTaskLog = 0;
  function format(value: unknown): string {
    try {
      if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
      if (typeof value === "string") return value;
      return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? `${item}n` : item) ?? String(value);
    } catch { return "[Unserializable console value]"; }
  }
  function enqueue(level: string, values: unknown[]) {
    if (queue.length >= 1000) queue.shift();
    queue.push({ level, message: values.map(format).join(" ").slice(0, 64 * 1024) });
    scheduleFlush();
  }
  for (const level of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    const original = console[level].bind(console);
    console[level] = (...values: unknown[]) => {
      original(...values);
      enqueue(level === "trace" ? "debug" : level, level === "trace" ? [...values, new Error().stack] : values);
    };
  }
  window.addEventListener("error", event => enqueue("error", [event.error ?? `${event.message} (${event.filename}:${event.lineno}:${event.colno})`]));
  window.addEventListener("unhandledrejection", event => enqueue("error", ["Unhandled promise rejection:", event.reason]));
  if (import.meta.env.APP_DEBUG) {
    let lastHeartbeat = performance.now();
    window.setInterval(() => {
      const now = performance.now();
      const gapMs = Math.round(now - lastHeartbeat);
      lastHeartbeat = now;
      enqueue("info", [`WebView heartbeat gap_ms=${gapMs} visibility=${document.visibilityState} url=${window.location.pathname}`]);
    }, 10_000);
    window.addEventListener("pageshow", () => {
      const now = performance.now();
      const gapMs = Math.round(now - lastHeartbeat);
      lastHeartbeat = now;
      enqueue("warn", [`WebView pageshow gap_ms=${gapMs} visibility=${document.visibilityState}`]);
    });
    window.addEventListener("focus", () => enqueue("info", ["WebView focus"]));
    window.addEventListener("blur", () => enqueue("info", ["WebView blur"]));
  }
  if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
    const observer = new PerformanceObserver(list => {
      const now = Date.now();
      if (now - lastLongTaskLog < 5_000) return;
      const tasks = list.getEntries().filter(entry => entry.duration >= 250);
      if (tasks.length === 0) return;
      lastLongTaskLog = now;
      const longest = Math.max(...tasks.map(entry => Math.round(entry.duration)));
      enqueue("warn", [`WebView longtask count=${tasks.length} max_ms=${longest} visibility=${document.visibilityState}`]);
    });
    observer.observe({ type: "longtask", buffered: true });
  }
  function flush(): Promise<void> {
    if (flushTimer !== undefined) {
      window.clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (pending) return pending;
    if (queue.length === 0) return Promise.resolve();
    const entries = queue.splice(0, 100);
    pending = invoke<void>("write_console_logs", { entries })
      .catch(error => { originalError("Cannot write console logs:", error); })
      .finally(() => {
        pending = undefined;
        scheduleFlush();
      });
    return pending;
  }
  function scheduleFlush() {
    if (queue.length && !pending && flushTimer === undefined) {
      flushTimer = window.setTimeout(() => { void flush(); }, 250);
    }
  }
  flushPendingLogs = async () => {
    while (pending || queue.length) await flush();
  };
  window.addEventListener("pagehide", () => void flush());
  enqueue("info", ["Webview started", window.location.href]);
}

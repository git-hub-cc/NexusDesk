import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";

type RestartRequest = { id: string; requester: string };
type RestartResponse = { id: string; label: string; ready: boolean };

let prepare: (() => Promise<boolean>) | undefined;
let preparing = false;
let restarting = false;
let preparedRequest: string | undefined;
const activeRequests = new Set<string>();

function releaseWindow(id: string) {
  if (preparedRequest !== id) return;
  preparedRequest = undefined;
  document.getElementById("root")?.removeAttribute("inert");
}

export function setRestartPreparation(handler: () => Promise<boolean>) {
  prepare = handler;
}

async function prepareWindow() {
  if (preparing || preparedRequest || !prepare) return false;
  preparing = true;
  try { return await prepare(); }
  catch (error) { console.error("重启前保存失败:", error); return false; }
  finally { preparing = false; }
}

export async function installRestartListener() {
  await listen<string>("application-restart-cancel", ({ payload }) => {
    activeRequests.delete(payload);
    releaseWindow(payload);
  });
  await listen<RestartRequest>("application-restart-prepare", async ({ payload }) => {
    activeRequests.add(payload.id);
    const ready = await prepareWindow();
    const active = activeRequests.delete(payload.id);
    if (ready && active) {
      preparedRequest = payload.id;
      document.getElementById("root")?.setAttribute("inert", "");
    }
    await emitTo(payload.requester, "application-restart-response", {
      id: payload.id, label: getCurrentWindow().label, ready: ready && active,
    });
  });
}

export async function requestApplicationRestart() {
  if (restarting) throw new Error("正在准备重启，请稍候。");
  restarting = true;
  try {
    const requester = getCurrentWindow().label;
    const id = crypto.randomUUID();
    const windows = (await getAllWindows()).filter(({ label }) =>
      (label === "main" || label.startsWith("window-")) && !label.includes("-browser-"));
    const pending = new Set(windows.map(({ label }) => label).filter(label => label !== requester));
    let finish!: (ready: boolean) => void;
    const responses = new Promise<boolean>(resolve => { finish = resolve; });
    const unlisten = await listen<RestartResponse>("application-restart-response", ({ payload }) => {
      if (payload.id !== id || !pending.has(payload.label)) return;
      if (!payload.ready) { finish(false); return; }
      pending.delete(payload.label);
      if (!pending.size) finish(true);
    });
    // 窗口尚未初始化、失去响应或用户长期未处理确认框时，取消本次重启。
    const timeout = window.setTimeout(() => finish(false), 60_000);
    try {
      if (!pending.size) finish(true);
      await Promise.all([...pending].map(label => emitTo(label, "application-restart-prepare", { id, requester })));
      if (!await responses || !await prepareWindow()) {
        throw new Error("重启已取消：窗口取消了保存、保存失败或未及时响应。");
      }
      const current = (await getAllWindows()).filter(({ label }) =>
        (label === "main" || label.startsWith("window-")) && !label.includes("-browser-"));
      if (current.some(({ label }) => !windows.some(previous => previous.label === label))) {
        throw new Error("准备期间打开了新窗口，请重新尝试重启。");
      }
      await invoke("browser_restart_application");
    } finally {
      window.clearTimeout(timeout);
      unlisten();
      await Promise.allSettled(windows.map(({ label }) => emitTo(label, "application-restart-cancel", id)));
    }
  } finally { restarting = false; }
}

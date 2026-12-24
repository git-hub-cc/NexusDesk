import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";

const browserSession = crypto.randomUUID();

export async function initializeBrowserSession() {
  const result = await invoke<{ pending: string[]; blocked: string[] }>("browser_begin_session", { session: browserSession });
  if (result.pending.length) console.warn("旧网页已隐藏，正在后台清理:", result.pending);
  return result;
}

const pendingOpens = new Map<string, { focusOnCreate: boolean; finish: (error?: Error) => void }>();

export function openBrowserAndWait(tabId: string, { focusOnCreate }: { focusOnCreate: boolean }, openTab: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => finishBrowserOpen(tabId, new Error("等待新网页打开超时。")), 15_000);
    pendingOpens.set(tabId, {
      focusOnCreate,
      finish: error => {
        window.clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      },
    });
    try {
      openTab();
    } catch (error) {
      finishBrowserOpen(tabId, new Error(String(error)));
    }
  });
}

export function browserOpenFocusOnCreate(tabId: string): boolean | undefined {
  return pendingOpens.get(tabId)?.focusOnCreate;
}

export function finishBrowserOpen(tabId: string, error?: Error) {
  const pending = pendingOpens.get(tabId);
  pendingOpens.delete(tabId);
  pending?.finish(error);
}

export function reserveBrowser(_url?: string): { label: string; warm: boolean; loaded?: boolean } {
  return {
    label: `${getCurrentWindow().label}-browser-${browserSession}-${crypto.randomUUID()}`,
    warm: false,
  };
}

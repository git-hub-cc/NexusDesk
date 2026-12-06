import { getCurrentWindow } from "@tauri-apps/api/window";

const pendingOpens = new Map<string, (error?: Error) => void>();

export function openBrowserAndWait(tabId: string, openTab: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => finishBrowserOpen(tabId, new Error("等待新网页打开超时。")), 15_000);
    pendingOpens.set(tabId, error => {
      window.clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    });
    try {
      openTab();
    } catch (error) {
      finishBrowserOpen(tabId, new Error(String(error)));
    }
  });
}

export function finishBrowserOpen(tabId: string, error?: Error) {
  const finish = pendingOpens.get(tabId);
  pendingOpens.delete(tabId);
  finish?.(error);
}

export function reserveBrowser(_url?: string): { label: string; warm: boolean; loaded?: boolean } {
  return {
    label: `${getCurrentWindow().label}-browser-${crypto.randomUUID()}`,
    warm: false,
  };
}

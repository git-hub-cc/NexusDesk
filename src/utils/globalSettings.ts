import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createJSONStorage } from "zustand/middleware";
import globalSettingKeys from "../../src-tauri/src/commands/settings/global_setting_keys.json";

const cache: Record<string, string> = {};
type Write = { key: string; previous: string | null; value: string; failures?: number; retryAt?: number };
const pending: Write[] = [];
let running: Promise<void> | null = null;
let refreshing = false;
let refreshAgain = false;
let writeTimer: number | undefined;
const rejected = new Set<string>();

function scheduleWriteRetry() {
  if (writeTimer !== undefined) window.clearTimeout(writeTimer);
  writeTimer = undefined;
  if (!pending.length) return;
  const keys = new Set<string>();
  let retryAt = Infinity;
  for (const entry of pending) {
    if (keys.has(entry.key)) continue;
    keys.add(entry.key);
    retryAt = Math.min(retryAt, entry.retryAt ?? 0);
  }
  writeTimer = window.setTimeout(() => {
    writeTimer = undefined;
    void flushGlobalSettings(true).catch(error => console.error("Cannot save global settings:", error));
  }, Math.max(0, retryAt - Date.now()));
}

export function isGlobalSetting(key: string): boolean {
  return globalSettingKeys.keys.includes(key) || globalSettingKeys.prefixes.some(prefix => key.startsWith(prefix));
}

function changed() { window.dispatchEvent(new Event("global-settings-changed")); }

export const settingsStorage = {
  entries(prefix: string): [string, string][] {
    if (isTauri()) return Object.entries(cache).filter(([key]) => key.startsWith(prefix));
    return Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => [key, localStorage.getItem(key) || ""]);
  },
  getItem(key: string): string | null {
    return isTauri() ? cache[key] ?? null : localStorage.getItem(key);
  },
  setItem(key: string, value: string): void {
    if (!isTauri()) { localStorage.setItem(key, value); return; }
    if (!isGlobalSetting(key)) {
      throw new Error(`Unknown global setting: ${key}`);
    }
    if (rejected.has(key)) return; // 已报告过，升级或重启后端后重试。
    const previous = cache[key] ?? null;
    if (previous === value) return;
    cache[key] = value;
    pending.push({ key, previous, value });
    void flushGlobalSettings(true).catch(error => console.error("Cannot save global settings:", error));
  },
  removeItem(): void {
    // Store 通过 setItem 删除单个历史或配置条目，
    // 使后端能够将删除与其他窗口的并发变更合并。
    throw new Error("Remove individual settings entries instead of clearing the global store");
  },
};

export const globalJsonStorage = createJSONStorage(() => settingsStorage);

export async function readPersistedGlobalSetting(key: string): Promise<string | null> {
  if (!isTauri()) return settingsStorage.getItem(key);
  await flushGlobalSettings(true).catch(error => console.error("Cannot save global settings:", error));
  if (pending.some(entry => entry.key === key)) throw new Error("设置尚未保存，请稍后重试。");
  const values = await invoke<Record<string, string>>("read_global_settings");
  if (pending.some(entry => entry.key === key)) throw new Error("设置尚未保存，请稍后重试。");
  return values[key] ?? null;
}

export function flushGlobalSettings(onlyDue = false): Promise<void> {
  if (running) return running;
  running = (async () => {
    const blocked = new Set<string>();
    let failure: unknown;
    for (let index = 0; index < pending.length;) {
      const entry = pending[index];
      if (blocked.has(entry.key) || (onlyDue && (entry.retryAt ?? 0) > Date.now())) {
        blocked.add(entry.key);
        index++;
        continue;
      }
      let merged: string;
      try {
        const { key, previous, value } = entry;
        merged = await invoke<string>("write_global_setting", { key, previous, value });
      } catch (error) {
        if (String(error).includes("Unknown global setting")) {
          rejected.add(entry.key);
          const edits = pending.filter(item => item.key === entry.key);
          const rollback = cache[entry.key] === edits[edits.length - 1].value;
          if (rollback) {
            if (entry.previous === null) delete cache[entry.key];
            else cache[entry.key] = entry.previous;
          }
          for (let i = pending.length - 1; i >= 0; i--) {
            if (pending[i].key === entry.key) pending.splice(i, 1);
          }
          if (rollback) changed();
          console.error(`Global setting rejected key=${entry.key}:`, error);
          continue;
        }
        entry.failures = (entry.failures ?? 0) + 1;
        entry.retryAt = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(entry.failures, 5));
        blocked.add(entry.key);
        failure ??= new Error(`Cannot write global setting key=${entry.key}: ${String(error)}`);
        index++;
        continue;
      }
      pending.splice(index, 1);
      if (cache[entry.key] === entry.value && merged !== entry.value) {
        cache[entry.key] = merged;
        changed();
      }
    }
    if (failure) throw failure;
  })().finally(() => {
    running = null;
    scheduleWriteRetry();
  });
  return running;
}

export async function refreshGlobalSettings(): Promise<void> {
  if (!isTauri()) return;
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      await running?.catch(() => {});
      const before = { ...cache };
      const pendingBeforeRead = new Set(pending.map(entry => entry.key));
      const values = await invoke<Record<string, string>>("read_global_settings");
      let updated = false;
      for (const key of new Set([...Object.keys(before), ...Object.keys(values)])) {
        if (cache[key] !== before[key] || pendingBeforeRead.has(key) || pending.some(entry => entry.key === key)) continue;
        if (cache[key] !== values[key]) {
          if (values[key] === undefined) delete cache[key];
          else cache[key] = values[key];
          updated = true;
        }
      }
      if (updated) changed();
    } while (refreshAgain);
  } finally { refreshing = false; }
}

export async function initializeGlobalSettings(): Promise<void> {
  if (!isTauri()) return;
  let listening = false;
  let watching = false;
  let initialized = false;
  let invalidatedDuringInit = false;
  let retry: number | undefined;
  let attaching: Promise<void> | undefined;
  const attach = () => attaching ??= (async () => {
    if (!listening) {
      await listen<boolean>("global-settings-invalidated", ({ payload: failed }) => {
        if (failed) watching = false;
        if (initialized) refresh();
        else invalidatedDuringInit = true;
      });
      listening = true;
    }
    if (!watching) {
      await invoke("watch_global_settings");
      watching = true;
    }
  })().finally(() => { attaching = undefined; });
  const scheduleRetry = (error: unknown) => {
    console.error("Cannot synchronize global settings:", error);
    retry ??= window.setTimeout(() => { retry = undefined; refresh(); }, 2000);
  };
  const refresh = () => {
    void attach().catch(scheduleRetry).then(refreshGlobalSettings).catch(scheduleRetry);
  };
  await attach().catch(scheduleRetry);
  await refreshGlobalSettings();
  initialized = true;
  if (invalidatedDuringInit) refresh();
  window.addEventListener("focus", refresh);
  window.addEventListener("pagehide", () => { void flushGlobalSettings().catch(console.error); });
}

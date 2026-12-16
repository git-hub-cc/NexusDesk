import { isRecord } from "./jsonTypes";
import { useEffect, useRef, useState } from "react";
import { settingsStorage } from "./globalSettings";

const queues = new Map<string, Promise<void>>();
const flushers = new Set<() => void | Promise<void>>();

export function registerSettingsFlusher(flush: () => Promise<void>) {
  flushers.add(flush);
  window.addEventListener("pagehide", () => { void flush().catch(console.error); });
}

export async function flushSettingsAutosaves(): Promise<void> {
  const pending = Array.from(flushers, flush => flush());
  await Promise.all([...pending, ...queues.values()]);
}

export function waitForSettingsSave(key: string): Promise<void> {
  return (queues.get(key) || Promise.resolve()).catch(() => {});
}

export function readSettingsDraft(key: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(settingsStorage.getItem(key) || "null");
    return isRecord(value) ? value : {};
  } catch { return {}; }
}

export function useSettingsAutosave<T>(key: string, value: T, enabled: boolean, save: (value: T) => Promise<void>, { draft = true, delay = 500 } = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const pending = useRef<(() => void) | null>(null);
  const serialized = JSON.stringify(value);
  const valueRef = useRef(value);
  useEffect(() => { valueRef.current = value; }, [value]);
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    mounted.current = true;
    const flush = () => pending.current?.();
    flushers.add(flush);
    window.addEventListener("pagehide", flush);
    return () => {
      mounted.current = false;
      flushers.delete(flush);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [key]);

  useEffect(() => {
    if (!enabled) return;
    if (draft) settingsStorage.setItem(key, serialized);
    const write = saveRef.current;
    const snapshot = structuredClone(valueRef.current);
    const flush = () => {
      if (pending.current !== flush) return;
      pending.current = null;
      if (mounted.current) { setBusy(true); setError(""); }
      const task = (queues.get(key) || Promise.resolve()).catch(() => {}).then(() => write(snapshot));
      queues.set(key, task);
      void task.then(() => {
        if (draft && settingsStorage.getItem(key) === serialized) settingsStorage.setItem(key, "");
      }).catch(reason => {
        if (mounted.current) setError(String(reason));
        console.error("设置保存失败，输入已保留：", reason);
      }).finally(() => {
        if (queues.get(key) === task) {
          queues.delete(key);
          if (mounted.current) setBusy(false);
        }
      });
    };
    pending.current = flush;
    const timer = window.setTimeout(flush, delay);
    return () => window.clearTimeout(timer);
  }, [key, serialized, enabled, draft, delay]);

  const flush = async () => {
    pending.current?.();
    await queues.get(key);
  };
  return { busy, error, flush };
}

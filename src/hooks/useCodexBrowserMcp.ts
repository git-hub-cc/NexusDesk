import { readPersistedGlobalSetting } from "@/utils/globalSettings";
import { useGlobalPreference } from "./usePersistentState";

const settingKey = "nexusdesk.codex.browserMcpEnabled";

function normalizeBrowserMcpEnabled(value: unknown): boolean {
  return value !== false;
}

export function useCodexBrowserMcp() {
  return useGlobalPreference(settingKey, normalizeBrowserMcpEnabled);
}

export async function readCodexBrowserMcpEnabled(): Promise<boolean> {
  return await readPersistedGlobalSetting(settingKey) !== "false";
}

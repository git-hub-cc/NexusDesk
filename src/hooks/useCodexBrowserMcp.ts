import { readPersistedGlobalSetting } from "@/utils/globalSettings";
import { useGlobalPreference } from "./usePersistentState";

const settingKey = "nexusdesk.codex.browserMcpEnabled";
const promptKey = "nexusdesk.codex.browserMcpPrompt";
export const DEFAULT_BROWSER_MCP_PROMPT = "根据网页，";

function normalizeBrowserMcpEnabled(value: unknown): boolean {
  return value === true;
}

export function useCodexBrowserMcp() {
  return useGlobalPreference(settingKey, normalizeBrowserMcpEnabled);
}

export async function readCodexBrowserMcpEnabled(): Promise<boolean> {
  return await readPersistedGlobalSetting(settingKey) === "true";
}

function normalizeBrowserMcpPrompt(value: unknown): string {
  return typeof value === "string" ? value : DEFAULT_BROWSER_MCP_PROMPT;
}

export function useCodexBrowserMcpPrompt() {
  return useGlobalPreference(promptKey, normalizeBrowserMcpPrompt);
}

export async function readCodexBrowserMcpPrompt(): Promise<string> {
  const raw = await readPersistedGlobalSetting(promptKey);
  const prompt = normalizeBrowserMcpPrompt(raw === null ? undefined : JSON.parse(raw));
  return prompt.replace(/\r\n?/g, "\n").replace(/\p{Cc}/gu, char => char === "\n" ? char : " ").trim()
    || DEFAULT_BROWSER_MCP_PROMPT;
}

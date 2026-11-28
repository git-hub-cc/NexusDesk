import { invoke } from "@tauri-apps/api/core";
import { settingsStorage } from "@/utils/globalSettings";
import { fsApi, type GraphSyncData, type LogicalSyncData } from "@/utils/api";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { loadNavigationData, saveNavigationData, type NavigationData } from "./navigationData";

export type NavigationSyncProvider = "github" | "gitlab" | "gitee";
const REPO_KEYS: Record<NavigationSyncProvider, string> = { github: "nexusdesk.navigation.githubRepo", gitlab: "nexusdesk.navigation.gitlabRepo", gitee: "nexusdesk.navigation.giteeRepo" };
const PROVIDER_KEY = "nexusdesk.navigation.provider";
const SYNC_ENABLED_KEY = "nexusdesk.navigation.syncEnabled";
const SYNC_NAVIGATION_KEY = "nexusdesk.cloudSync.myNavigation";
const SYNC_LOGICAL_KEY = "nexusdesk.cloudSync.logicalPartitions";
const SYNC_GRAPH_KEY = "nexusdesk.cloudSync.graphPartitions";
const LEGACY_TOKEN_KEY = "navhub-github-token";
const LEGACY_REPO_KEY = "navhub-github-repo";
const DATA_FILE = "navhub.json";
const LOGICAL_FILE = "logical-partitions.json";
const GRAPH_FILE = "graph-partitions.json";
type SyncStatus = "disconnected" | "connecting" | "connected" | "syncing" | "error" | "conflict";
export type NavigationSyncState = { status: SyncStatus; provider: NavigationSyncProvider; user: string; repo: string; lastSync: number | null; error: string; logicalNotice?: string; fileErrors?: Partial<Record<SyncChannel, string>> };

let current: NavigationSyncState = { status: "disconnected", provider: "github", user: "", repo: "", lastSync: null, error: "" };
let connected = false;
let githubBranch = "main";
type SyncChannel = "navigation" | "logical" | "graph";
let lastNavigationSnapshot: string | null = null;
let lastLogicalSnapshot: string | null = null;
let ready = false;
let suppressSave = false;
const timers: Partial<Record<SyncChannel, number>> = {};
const queues: Record<SyncChannel, Promise<void>> = { navigation: Promise.resolve(), logical: Promise.resolve(), graph: Promise.resolve() };
const active = new Set<SyncChannel>();
const subscribers = new Set<(state: NavigationSyncState) => void>();

function update(patch: Partial<NavigationSyncState>) {
  current = { ...current, ...patch };
  for (const listener of subscribers) listener(current);
}

export function getNavigationSyncState() { return current; }
export function subscribeNavigationSync(listener: (state: NavigationSyncState) => void) {
  subscribers.add(listener);
  listener(current);
  return () => subscribers.delete(listener);
}

function navigationSnapshot(data: NavigationData) {
  return {
    navigationData: { categories: data.categories.filter(category => category.categoryId === "custom-user-sites") },
    preferences: {
      proxyMode: localStorage.getItem("proxy-mode-preference") === "true",
    },
  };
}

async function syncNavigation(mergeRemote = true) {
  if (!getCloudSyncSelection().myNavigation) return false;
  const local = await loadNavigationData();
  const proxyMode = localStorage.getItem("proxy-mode-preference") === "true";
  const result = await invoke<{ data: NavigationData; proxyMode: boolean; snapshot: unknown }>("cloud_sync_navigation", {
    provider: current.provider, repo: current.repo, branch: githubBranch, local,
    proxyMode, mergeRemote,
  });
  if (JSON.stringify(await loadNavigationData()) !== JSON.stringify(local)
    || proxyMode !== (localStorage.getItem("proxy-mode-preference") === "true")) {
    queuePush("navigation");
    return;
  }
  suppressSave = true;
  try {
    if (JSON.stringify(local) !== JSON.stringify(result.data)) saveNavigationData(result.data);
    const changed = result.proxyMode !== (localStorage.getItem("proxy-mode-preference") === "true");
    localStorage.setItem("proxy-mode-preference", String(result.proxyMode));
    if (changed) window.dispatchEvent(new CustomEvent("nexusdesk-navigation-preferences-changed", { detail: { proxyMode: result.proxyMode } }));
  } finally { suppressSave = false; }
  lastNavigationSnapshot = JSON.stringify(result.snapshot);
}

function logicalPath(path: string) {
  const value = path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
  return /^(?:[a-z]:|\/\/)/i.test(value) ? value.toLowerCase() : value;
}

function entryKey(entry: LogicalSyncData["entries"][number]) {
  return JSON.stringify([entry.kind, logicalPath(entry.path), entry.category]);
}

function logicalSnapshot(data: LogicalSyncData) {
  return JSON.stringify(["global", [...data.folders].sort(), data.entries.map(entryKey).sort()]);
}

async function syncLogical() {
  if (!getCloudSyncSelection().logicalPartitions) { update({ logicalNotice: "" }); return false; }
  const root = useWorkspaceStore.getState().rootPath ?? "";
  const result = await invoke<{ changedDuringSync: boolean; data: LogicalSyncData }>("cloud_sync_partitions", {
    provider: current.provider, repo: current.repo, branch: githubBranch, channel: "logical", root,
  });
  if (!result.changedDuringSync) lastLogicalSnapshot = logicalSnapshot(result.data);
  else queuePush("logical");
}

function graphCategoryKey(category: GraphSyncData["categories"][number]) { return category.name.toLocaleLowerCase(); }
function graphFileKey(file: GraphSyncData["files"][number]) { return JSON.stringify([file.category.toLocaleLowerCase(), file.path.replace(/\\/g, "/")]); }
async function syncGraph() {
  if (!getCloudSyncSelection().graphPartitions) return false;
  const root = useWorkspaceStore.getState().rootPath;
  if (!root || root.startsWith("sftp:")) return false;
  const result = await invoke<{ changedDuringSync: boolean; data: GraphSyncData }>("cloud_sync_partitions", {
    provider: current.provider, repo: current.repo, branch: githubBranch, channel: "graph", root,
  });
  if (useWorkspaceStore.getState().rootPath !== root) return;
  if (!result.changedDuringSync) lastGraphSnapshot = graphSnapshot(root, result.data);
  else queuePush("graph");
}

function graphSnapshot(root: string, data: GraphSyncData) {
  return JSON.stringify([root, data.workspace, data.categories.map(category => [graphCategoryKey(category), category.color ?? null]).sort(), data.files.map(graphFileKey).sort()]);
}
let lastGraphSnapshot: string | null = null;

function publishError(channel: SyncChannel, error: unknown) {
  const fileName = channel === "navigation" ? DATA_FILE : channel === "logical" ? LOGICAL_FILE : GRAPH_FILE;
  const fileErrors = { ...current.fileErrors, [channel]: `${fileName}：${String(error)}` };
  update({ fileErrors, status: Object.values(fileErrors).some(value => value?.includes("版本已变化")) ? "conflict" : "error", error: Object.values(fileErrors).filter(Boolean).join("；") });
}

function enqueue(channel: SyncChannel, action: () => Promise<void | boolean>, shouldSync?: () => Promise<boolean>): Promise<void> {
  const task = queues[channel].then(async () => {
    try { if (shouldSync && !await shouldSync()) return; }
    catch (error) { publishError(channel, error); throw error; }
    active.add(channel);
    update({ status: "syncing" });
    try {
      const completed = await action();
      const fileErrors = { ...current.fileErrors };
      delete fileErrors[channel];
      update({ fileErrors, error: Object.values(fileErrors).filter(Boolean).join("；"), ...(completed === false ? {} : { lastSync: Date.now() }) });
    } catch (error) { publishError(channel, error); throw error; }
    finally {
      active.delete(channel);
      const errors = Object.values(current.fileErrors ?? {}).filter(Boolean);
      update({ status: errors.length ? (errors.some(value => value?.includes("版本已变化")) ? "conflict" : "error") : active.size ? "syncing" : "connected" });
    }
  });
  queues[channel] = task.catch(() => {});
  return task;
}

function queuePush(channel: SyncChannel, mergeRemote = false) {
  if (!ready || !connected || current.status === "disconnected") return;
  const selection = getCloudSyncSelection();
  if (!(channel === "navigation" ? selection.myNavigation : channel === "logical" ? selection.logicalPartitions : selection.graphPartitions)) return;
  window.clearTimeout(timers[channel]);
  timers[channel] = window.setTimeout(() => {
    const action = channel === "navigation" ? () => syncNavigation(mergeRemote) : channel === "logical" ? syncLogical : syncGraph;
    void enqueue(channel, action, async () => {
      if (current.fileErrors?.[channel]) return true;
      if (channel === "navigation") return mergeRemote || JSON.stringify(navigationSnapshot(await loadNavigationData())) !== lastNavigationSnapshot;
      const root = useWorkspaceStore.getState().rootPath;
      if (channel === "logical") return logicalSnapshot(await fsApi.getLogicalSyncData(root ?? "")) !== lastLogicalSnapshot;
      if (!root || root.startsWith("sftp:")) return true;
      return graphSnapshot(root, await fsApi.getGraphSyncData(root)) !== lastGraphSnapshot;
    }).catch(() => {});
  }, 1800);
}

window.addEventListener("nexusdesk-navigation-data-changed", () => {
  if (!suppressSave) queuePush("navigation");
});
window.addEventListener("nexusdesk-navigation-preferences-changed", () => {
  if (!suppressSave) queuePush("navigation");
});
window.addEventListener("nexusdesk-logical-data-changed", () => {
  if (!suppressSave) { queuePush("logical"); queuePush("graph"); }
});
window.addEventListener("nexusdesk-graph-data-changed", () => {
  if (!suppressSave) queuePush("graph");
});
window.addEventListener("nexusdesk-cloud-sync-selection-changed", () => {
  if (!suppressSave) { queuePush("navigation", true); queuePush("logical"); queuePush("graph"); }
  if (!getCloudSyncSelection().logicalPartitions) update({ logicalNotice: "" });
});

export function getCloudSyncSelection() {
  return {
    myNavigation: settingsStorage.getItem(SYNC_NAVIGATION_KEY) !== "false",
    logicalPartitions: settingsStorage.getItem(SYNC_LOGICAL_KEY) === "true",
    graphPartitions: settingsStorage.getItem(SYNC_GRAPH_KEY) === "true",
  };
}

export function setCloudSyncSelection(selection: { myNavigation: boolean; logicalPartitions: boolean; graphPartitions: boolean }) {
  settingsStorage.setItem(SYNC_NAVIGATION_KEY, String(selection.myNavigation));
  settingsStorage.setItem(SYNC_LOGICAL_KEY, String(selection.logicalPartitions));
  settingsStorage.setItem(SYNC_GRAPH_KEY, String(selection.graphPartitions));
  window.dispatchEvent(new Event("nexusdesk-cloud-sync-selection-changed"));
}

async function connect(tokenValue: string, repoValue: string, createIfMissing: boolean, provider = current.provider): Promise<NavigationData> {
  ready = false;
  for (const timer of Object.values(timers)) window.clearTimeout(timer);
  await Promise.all(Object.values(queues));
  current = { ...current, provider };
  update({ status: "connecting", error: "" });
  try {
    const result = await invoke<{ user: string; repo: string; branch: string }>("cloud_connect", { provider, token: tokenValue, repo: repoValue, create: createIfMissing });
    const { user: username, repo } = result;
    githubBranch = result.branch;
    connected = true;
    settingsStorage.setItem(REPO_KEYS[provider], repo);
    settingsStorage.setItem(PROVIDER_KEY, provider);
    current = { ...current, provider, user: username, repo, status: "connected", lastSync: null, error: "" };
    lastNavigationSnapshot = null;
    lastLogicalSnapshot = null;
    update({ fileErrors: {}, error: "", logicalNotice: "" });
    ready = true;
    settingsStorage.setItem(SYNC_ENABLED_KEY, "true");
    await syncSelected();
    update({ status: "connected", error: "" });
    return loadNavigationData();
  } catch (error) {
    update({ status: Object.values(current.fileErrors ?? {}).some(value => value?.includes("版本已变化")) ? "conflict" : "error", error: String(error) });
    throw error;
  }
}

let initialized: Promise<NavigationData | null> | undefined;
export function initializeNavigationSync(): Promise<NavigationData | null> {
  if (initialized) return initialized;
  initialized = (async () => {
    const storedProvider = settingsStorage.getItem(PROVIDER_KEY);
    let provider: NavigationSyncProvider = storedProvider === "gitlab" || storedProvider === "gitee" ? storedProvider : "github";
    update({ provider });
    if (settingsStorage.getItem(SYNC_ENABLED_KEY) === "false") return null;
    const savedToken = localStorage.getItem(LEGACY_TOKEN_KEY) || "";
    if (savedToken) provider = "github";
    const savedRepo = settingsStorage.getItem(REPO_KEYS[provider]) || localStorage.getItem(LEGACY_REPO_KEY) || "";
    const credentials = await invoke<Record<NavigationSyncProvider, boolean>>("cloud_credentials");
    if (!savedToken && !credentials[provider]) return null;
    try {
      const data = await connect(savedToken, savedRepo, false, provider);
      localStorage.removeItem(LEGACY_TOKEN_KEY);
      localStorage.removeItem(LEGACY_REPO_KEY);
      return data;
    }
    catch (error) {
      update({ status: "error", error: String(error) });
      return null;
    }
  })();
  return initialized;
}

export async function connectNavigationSync(tokenValue: string, repoValue: string, provider: NavigationSyncProvider) {
  const connection = connect(tokenValue, repoValue, true, provider);
  initialized = connection.catch(() => null);
  return connection;
}

async function syncSelected() {
  const selection = getCloudSyncSelection();
  const results = await Promise.allSettled([
    ...(selection.myNavigation ? [enqueue("navigation", syncNavigation)] : []),
    ...(selection.logicalPartitions ? [enqueue("logical", syncLogical)] : []),
    ...(selection.graphPartitions ? [enqueue("graph", syncGraph)] : []),
  ]);
  const failure = results.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

export async function syncNavigationNow() {
  if (!connected || !current.repo) throw new Error("请先连接云同步。");
  for (const timer of Object.values(timers)) window.clearTimeout(timer);
  await syncSelected();
}

export async function disconnectNavigationSync() {
  for (const timer of Object.values(timers)) window.clearTimeout(timer);
  ready = false;
  settingsStorage.setItem(SYNC_ENABLED_KEY, "false");
  await Promise.all(Object.values(queues));
  connected = false;
  update({ status: "disconnected", user: "", repo: "", lastSync: null, error: "", fileErrors: {}, logicalNotice: "" });
}

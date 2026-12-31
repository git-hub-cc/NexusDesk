import type { FileTreeEntry, HiddenLogicalFiles } from "@/features/files/utils/fileTree";
import { isWithinPath, normalizePath, parentPath, pathKey, pathName, pathTitles, samePath } from "@/utils/paths";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { fileOperationHistory, type FileOperationHistory } from "@/features/files/utils/fileOperationHistory";
import { confirmAction, showError, showMessage } from "@/utils/dialogs";
import { confirmDatabaseChanges, databaseEditors, type DatabaseEditorActions } from "@/features/database/utils/databaseEditor";
import { isDatabase } from "@/utils/assets";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { globalJsonStorage, settingsStorage } from "@/utils/globalSettings";
import debounce from "lodash/debounce";
import { buildTreeStatuses } from "@/features/files/utils/fileTreeAppearance";
import { fsApi, gitApi, type MoveOutcome, type TextEncoding, type TransferOptions, type TreeFileStatus } from "@/utils/api";
import { convertLineEndings, detectLineEnding, preserveLineEndings, type LineEnding } from "@/utils/lineEndings";
import type { ChangeDesc, Text } from "@codemirror/state";
import type { ReverseTreeNode } from "@/features/graph/utils/treeGraph";
import type { TreeLocationEntry } from "@/features/git/utils/gitTreeLocation";
import { isRemotePath, remotePath } from "@/features/workspace/utils/remote";
import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { useTerminalStore } from "./terminalStore";
import { restoreProjectLayout, useLayoutStore } from "./layoutStore";

export interface Tab {
  id: string;
  title: string;
  path: string;
  content?: string;
  diff?: string;
  diffStaged?: boolean;
  diffIndexVersion?: string;
  diffReadOnly?: boolean;
  diffLabels?: [string, string];
  diffContext?: { root: string; path: string };
  mergeConflict?: { root: string; ours: string; theirs: string; base: string };
  diffEntry?: { edge: "first" | "last"; token: number };
  imageDiff?: { repoPath: string; staged: boolean; commitId?: string };
  revision?: string;
  isDirty?: boolean;
  saveError?: string;
  autoRefreshTimedOut?: boolean;
  diskVersion?: string;
  encoding?: TextEncoding;
  encodingError?: boolean;
  formatChanging?: boolean;
  preferredLineEnding?: LineEnding;
  reloadToken?: number;
  markdownMode?: "source" | "preview" | "split"; // 适用于 Markdown, Tree, HTTP 文件的视图模式
  htmlRoot?: string;
  browser?: {
    root: string;
    url: string;
    documentTitle?: string;
    gdMusicProfile?: boolean;
    automation?: boolean;
    openedFromNavigationHome?: boolean;
    homeHistory?: { url: string; title: string; direction?: "forward" };
  };
  suppressInitialDownloads?: boolean;
  isPinned?: boolean;
  isExternal?: boolean;
  readOnly?: boolean;
  reverseTree?: ReverseTreeNode;
}

export async function confirmOpenDatabaseChanges() {
  for (const editor of [...databaseEditors.left.values(), ...databaseEditors.right.values()]) {
    if (!await confirmDatabaseChanges(editor, "离开工作区前，是否保存当前数据库的修改？")) return false;
  }
  return true;
}

export const MUSIC_HOME = "nexusdesk:music";
export const VIDEO_HOME = "nexusdesk:video";
export const CHAT_HOME = "nexusdesk:chat";
export const MIRROR_HOME = "nexusdesk:mirror";

export function hasAndroidMirrorTab(state: Pick<WorkspaceState, "leftTabs" | "rightTabs">) {
  return [...state.leftTabs, ...state.rightTabs].some(tab => tab.browser?.url === MIRROR_HOME);
}

function isAndroidMediaCacheTab(tab: Tab) {
  return tab.readOnly && /[/\\]android-media[/\\][0-9a-f]{64}[/\\][^/\\]+$/i.test(tab.path);
}

function persistedPinnedTabs(tabs: Tab[]): Tab[] {
  return tabs.filter(tab => tab.isPinned && !isAndroidMediaCacheTab(tab)).map(tab => {
    const { content, isDirty, saveError, autoRefreshTimedOut, diskVersion, reloadToken, suppressInitialDownloads, formatChanging, encodingError, ...metadata } = tab;
    // 虚拟视图需要保留快照，普通文件在启动时重新读取。
    return tab.reverseTree || tab.revision || tab.diff !== undefined ? { ...metadata, content } : metadata;
  });
}

function pinnedTabsByProject(state: WorkspaceState) {
  if (!state.rootPath || !state.pinnedTabsRestored) return state.projectPinnedTabs;
  return { ...state.projectPinnedTabs, [normalizePath(state.rootPath)]: {
    left: persistedPinnedTabs(state.leftTabs), right: persistedPinnedTabs(state.rightTabs),
  } };
}

type ProjectSession = {
  left: Tab[]; right: Tab[]; activeLeft: string | null; activeRight: string | null;
  focusedPane: PaneType; sidebarMode: SidebarMode;
};
function sessionsByProject(state: WorkspaceState) {
  if (!state.rootPath || !state.pinnedTabsRestored) return state.projectSessions;
  const metadata = (tabs: Tab[]) => tabs.filter(tab => !isAndroidMediaCacheTab(tab)).map(tab => {
    const { content, isDirty, saveError, autoRefreshTimedOut, diskVersion, reloadToken, suppressInitialDownloads, formatChanging, encodingError, ...rest } = tab;
    return tab.reverseTree || tab.revision || tab.diff !== undefined ? { ...rest, content } : rest;
  });
  return { ...state.projectSessions, [savedPathKey(state.rootPath)]: {
    left: metadata(state.leftTabs), right: metadata(state.rightTabs),
    activeLeft: state.activeLeftTabId, activeRight: state.activeRightTabId,
    focusedPane: state.focusedPane, sidebarMode: state.sidebarMode,
  } };
}

type PaneType = "left" | "right";
type SidebarMode = "physical" | "logical" | "graph";

// 输入暂停前，将不可变编辑器文档保留在 Zustand 外部。
type EditorTransaction = { before: Text; changes: ChangeDesc };
const editorChanges = new Map<string, { id: string; pane: PaneType; doc: Text; transaction?: EditorTransaction }>();
const syncEditorChanges = debounce(() => flushEditorContent(), 200, { maxWait: 1000 });

export function hasPendingEditorContent(id: string, pane: PaneType) {
  return editorChanges.has(`${pane}:${id}`);
}

export function queueEditorContent(id: string, doc: Text, pane: PaneType, transaction?: EditorTransaction) {
  if (isSnapshot) return;
  const state = useWorkspaceStore.getState();
  const tab = (pane === "left" ? state.leftTabs : state.rightTabs).find(tab => tab.id === id);
  if (!tab || tab.revision || tab.browser) return;
  const key = `${pane}:${id}`;
  const pending = editorChanges.get(key);
  if (pending) {
    transaction = transaction && pending.transaction && pending.doc === transaction.before
      ? { before: pending.transaction.before, changes: pending.transaction.changes.composeDesc(transaction.changes) }
      : undefined;
  }
  editorChanges.set(key, { id, pane, doc, transaction });
  syncEditorChanges();
}

export function flushEditorContent() {
  syncEditorChanges.cancel();
  const changes = [...editorChanges.values()];
  editorChanges.clear();
  for (const { id, pane, doc, transaction } of changes) {
    const state = useWorkspaceStore.getState();
    const tab = (pane === "left" ? state.leftTabs : state.rightTabs).find(tab => tab.id === id);
    if (!tab) continue;
    const content = doc.toString();
    state.updateTabContent(id, tab.preferredLineEnding ? convertLineEndings(content, tab.preferredLineEnding)
      : tab.encoding ? preserveLineEndings(tab.content ?? "", content, transaction) : content, pane);
  }
}

// 对每个文件串行写入，避免较早的编辑覆盖较新的编辑。
const pendingWrites = new Map<string, Promise<void>>();
const pendingFormats = new Map<string, Promise<void>>();

const savedPathKey = pathKey;

function normalizeRecentProjects(projects: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const path of projects) {
    const normalized = normalizePath(path);
    const key = pathKey(normalized);
    if (key && !unique.has(key)) unique.set(key, normalized);
    if (unique.size === 10) break;
  }
  return [...unique.values()];
}

type SaveEntry = { path: string; title: string; pane: PaneType; content: string; saved: string | undefined; version?: string; encoding?: TextEncoding; staged?: { root: string; path: string; version: string }; error?: string; schedule: ReturnType<typeof debounce> };
const saves = new Map<string, SaveEntry>();

function isEditableFile(tab: Tab) {
  return !tab.revision && !tab.diffReadOnly && (!tab.diffStaged || !!tab.diffIndexVersion) && !tab.readOnly && !tab.browser && !tab.reverseTree;
}

function ensureSaveEditor(entry: SaveEntry, focus = false) {
  const state = useWorkspaceStore.getState();
  const left = state.leftTabs.find(tab => samePath(tab.path, entry.path) && isEditableFile(tab));
  const tab = left ?? state.rightTabs.find(tab => samePath(tab.path, entry.path) && isEditableFile(tab));
  if (tab) {
    if (focus) state.setActiveTab(tab.id, left ? "left" : "right");
    return;
  }
  // 从内存恢复，文件已删除或无法读取时也不能丢失编辑入口。
  state.openTab({ id: normalizePath(entry.path), path: entry.path, title: entry.title,
    content: entry.content, diskVersion: entry.version, encoding: entry.encoding, isDirty: true, saveError: entry.error }, { pane: entry.pane });
}

export class FileSaveError extends Error {
  constructor(public readonly issues: { path: string; kind: "conflict" | "write" | "unsaved"; message: string }[]) {
    super(`以下文件尚未保存，请处理后重试：\n${issues.map(issue => `${issue.path}：${issue.message}`).join("\n")}`);
    this.name = "FileSaveError";
  }
}

const CONFLICT_ERROR = "FILE_CONFLICT: 文件已被其他程序修改，自动保存已暂停。请查看差异、载入磁盘版本或确认覆盖保存。";

export function isFileConflict(error?: string) {
  return !!error?.includes("FILE_CONFLICT:");
}

function markFile(path: string, content: string, isDirty: boolean, saveError?: string) {
  const update = (tabs: Tab[]) => tabs.map(tab => samePath(tab.path, path) && !tab.revision && !tab.diffReadOnly && (!tab.diffStaged || !!tab.diffIndexVersion) && tab.content === content
    ? { ...tab, isDirty, saveError } : tab);
  useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
}

function saveFile(path: string) {
  const key = pathKey(path);
  const entry = saves.get(key);
  if (!entry || pendingWrites.has(key) || isFileConflict(entry.error)) return;
  const write = Promise.resolve().then(async () => {
    do {
      const content = entry.content;
      const staged = entry.staged;
      if (entry.saved === content && !entry.error) {
        markFile(path, content, false);
        return;
      }
      try {
        let logicalChanged: boolean;
        if (staged) {
          entry.version ??= await fsApi.textVersion(entry.saved ?? "");
          const result = await gitApi.saveWorktreeAndIndex(staged.root, staged.path, content, entry.version, staged.version);
          entry.version = result.version;
          staged.version = result.indexVersion;
          logicalChanged = result.logicalChanged;
          const updateIndexVersion = (tabs: Tab[]) => tabs.map(tab => samePath(tab.path, path) && tab.diffStaged
            ? { ...tab, diffIndexVersion: result.indexVersion } : tab);
          useWorkspaceStore.setState(state => ({ leftTabs: updateIndexVersion(state.leftTabs), rightTabs: updateIndexVersion(state.rightTabs) }));
        } else if (isRemotePath(path)) {
          logicalChanged = await fsApi.writeFile(path, content);
        } else {
          entry.version ??= await fsApi.textVersion(entry.saved ?? "");
          const result = await fsApi.writeFileSnapshot(path, content, entry.version, { sourceEncoding: entry.encoding });
          entry.version = result.version;
          entry.encoding = result.encoding;
          logicalChanged = result.logicalChanged;
        }
        entry.saved = content;
        entry.error = undefined;
        const updateVersion = (tabs: Tab[]) => tabs.map(tab => samePath(tab.path, path) && !tab.revision && !tab.diffReadOnly && (!tab.diffStaged || !!tab.diffIndexVersion)
          ? { ...tab, diskVersion: entry.version, encoding: entry.encoding } : tab);
        useWorkspaceStore.setState(state => ({ leftTabs: updateVersion(state.leftTabs), rightTabs: updateVersion(state.rightTabs) }));
        markFile(path, content, false);
        if (logicalChanged) await useWorkspaceStore.getState().fetchLogicalTree();
        else useWorkspaceStore.setState(state => ({ indexRevision: state.indexRevision + 1 }));
      } catch (error) {
        const conflict = isFileConflict(String(error));
        entry.error = conflict ? CONFLICT_ERROR : String(error);
        entry.schedule.cancel();
        markFile(path, entry.content, true, entry.error);
        ensureSaveEditor(entry);
        if (conflict) console.warn("文件保存冲突，已暂停自动保存", path, error);
        else console.error("Failed to save file:", path, error);
        return;
      }
    } while (entry.content !== entry.saved && !entry.error);
  }).finally(() => {
    if (pendingWrites.get(key) === write) pendingWrites.delete(key);
  });
  pendingWrites.set(key, write);
}

export async function resolveFileConflict(path: string, action: "reload" | "overwrite" | "compare") {
  flushEditorContent();
  await pendingWrites.get(pathKey(path));
  const entry = saves.get(pathKey(path));
  if (!entry || !isFileConflict(entry.error)) return;
  ensureSaveEditor(entry, true);
  const snapshot = await fsApi.readFileSnapshot(entry.path, true, manualEncoding(entry.encoding));
  flushEditorContent();
  if (saves.get(pathKey(path)) !== entry || !isFileConflict(entry.error)) return;
  if (action === "compare") {
    const content = entry.content;
    const diff = await fsApi.compareText(snapshot.content, content);
    useWorkspaceStore.getState().openTab({
      id: `conflict:${entry.path}:${Date.now()}`, path: entry.path, title: `${entry.title} · 保存冲突`,
      content, diff, diffReadOnly: true, diffLabels: ["磁盘版本", "编辑版本"],
    });
    return;
  }
  entry.schedule.cancel();
  entry.version = snapshot.version;
  entry.encoding = snapshot.encoding;
  entry.saved = snapshot.content;
  entry.error = undefined;
  if (action === "reload") entry.content = snapshot.content;
  const update = (tabs: Tab[]) => tabs.map(item => samePath(item.path, entry.path) && isEditableFile(item)
    ? { ...item, content: entry.content, diskVersion: snapshot.version, encoding: snapshot.encoding, preferredLineEnding: undefined, reloadToken: action === "reload" ? (item.reloadToken ?? 0) + 1 : item.reloadToken,
      isDirty: action === "overwrite", saveError: undefined } : item);
  useWorkspaceStore.setState(current => ({ leftTabs: update(current.leftTabs), rightTabs: update(current.rightTabs) }));
  if (action === "overwrite") {
    saveFile(entry.path);
    await pendingWrites.get(pathKey(entry.path));
    if (entry.error) throw new Error(entry.error);
  }
}

function markExternalConflict(path: string) {
  const entry = saves.get(pathKey(path));
  if (entry) {
    entry.error = CONFLICT_ERROR;
    entry.schedule.cancel();
    markFile(path, entry.content, true, entry.error);
  }
}

export function retryFileSave(path: string) {
  saves.get(pathKey(path))?.schedule.cancel();
  saveFile(path);
}

export async function flushPendingWrites() {
  flushEditorContent();
  for (const entry of saves.values()) entry.schedule.flush();
  while (pendingWrites.size || pendingFormats.size) {
    await Promise.allSettled([...pendingWrites.values(), ...pendingFormats.values()]);
  }
  const failed = [...saves.values()].filter(entry => entry.error || entry.content !== entry.saved);
  if (failed.length) {
    for (const entry of failed) ensureSaveEditor(entry);
    ensureSaveEditor(failed[0], true);
    throw new FileSaveError(failed.map(entry => ({ path: entry.path,
      kind: isFileConflict(entry.error) ? "conflict" : entry.error ? "write" : "unsaved",
      message: entry.error ?? "仍有未保存的编辑" })));
  }
}

function manualEncoding(encoding?: TextEncoding) {
  return encoding === "gb18030" || encoding === "utf16LeNoBom" || encoding === "utf16BeNoBom" ? encoding : undefined;
}

export function readOpenFileSnapshot(path: string, allowMissing = false) {
  const { leftTabs, rightTabs } = useWorkspaceStore.getState();
  const tab = [...leftTabs, ...rightTabs].find(tab => samePath(tab.path, path) && tab.diff === undefined && !tab.revision);
  return fsApi.readFileSnapshot(path, allowMissing, manualEncoding(tab?.encoding));
}

type FileFormatChange = { reload: TextEncoding } | { encoding: TextEncoding } | { lineEnding: LineEnding };

export async function changeFileFormat(path: string, change: FileFormatChange) {
  const key = pathKey(path);
  const getTab = () => {
    const { leftTabs, rightTabs } = useWorkspaceStore.getState();
    return [...leftTabs, ...rightTabs].find(tab => samePath(tab.path, path) && tab.diff === undefined && isEditableFile(tab));
  };
  flushEditorContent();
  const original = getTab();
  if (!original || pendingFormats.has(key)) return;
  if ("reload" in change && original.isDirty && !await confirmAction("重新打开将丢弃当前未保存的编辑。", {
    title: "以指定编码重新打开", confirmLabel: "重新打开", cancelLabel: "取消", defaultAction: "cancel",
  })) return;
  flushEditorContent();
  const current = getTab();
  if (!current || pendingFormats.has(key) || (!("reload" in change) && (!current.diskVersion || current.saveError))) return;
  const patchTabs = (patch: (tab: Tab) => Partial<Tab>) => {
    const update = (tabs: Tab[]) => tabs.map(tab => samePath(tab.path, path) && tab.diff === undefined && isEditableFile(tab)
      ? { ...tab, ...patch(tab) } : tab);
    useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
  };
  patchTabs(() => ({ formatChanging: true }));
  saves.get(key)?.schedule.cancel();
  const operation = (async () => {
    await pendingWrites.get(key);
    const tab = getTab();
    if (!tab) return;
    const entry = saves.get(key);
    let snapshot;
    let preferredLineEnding = tab.preferredLineEnding;
    if ("reload" in change) {
      snapshot = await fsApi.readFileSnapshot(path, false, change.reload);
      preferredLineEnding = undefined;
    } else {
      if (tab.saveError) throw new Error(tab.saveError);
      const targetEncoding = "encoding" in change ? change.encoding : undefined;
      const content = "lineEnding" in change ? convertLineEndings(tab.content ?? "", change.lineEnding) : tab.content ?? "";
      if ("lineEnding" in change) preferredLineEnding = change.lineEnding;
      const result = await fsApi.writeFileSnapshot(path, content, tab.diskVersion!, { sourceEncoding: tab.encoding, targetEncoding });
      snapshot = { ...result, content };
      if (result.logicalChanged) void useWorkspaceStore.getState().fetchLogicalTree().catch(console.error);
      else useWorkspaceStore.setState(state => ({ indexRevision: state.indexRevision + 1 }));
    }
    if (entry) {
      entry.content = entry.saved = snapshot.content;
      entry.version = snapshot.version;
      entry.encoding = snapshot.encoding;
      entry.error = undefined;
    }
    patchTabs(item => ({
      content: snapshot.content, diskVersion: snapshot.version, encoding: snapshot.encoding, encodingError: false,
      preferredLineEnding, reloadToken: (item.reloadToken ?? 0) + 1, isDirty: false, saveError: undefined,
    }));
  })().finally(() => {
    pendingFormats.delete(key);
    patchTabs(() => ({ formatChanging: false }));
    const entry = saves.get(key);
    if (entry && entry.content !== entry.saved && !entry.error) entry.schedule();
  });
  pendingFormats.set(key, operation);
  await operation;
}

export async function restoreLocalVersion(path: string, versionContent: string | ((encoding?: TextEncoding) => Promise<string>)) {
  await flushPendingWrites();
  const snapshot = isRemotePath(path) ? undefined : await readOpenFileSnapshot(path, true);
  const content = typeof versionContent === "string" ? versionContent : await versionContent(manualEncoding(snapshot?.encoding));
  let version: string | undefined;
  let encoding: TextEncoding | undefined;
  if (snapshot) {
    const saved = await fsApi.writeFileSnapshot(path, content, snapshot.version!, { sourceEncoding: snapshot.encoding });
    ({ version, encoding } = saved);
  } else {
    await fsApi.writeFile(path, content);
  }
  const entry = saves.get(pathKey(path));
  if (entry) { entry.schedule.cancel(); entry.content = content; entry.saved = content; entry.version = version; entry.encoding = encoding; entry.error = undefined; }
  const update = (tabs: Tab[]) => tabs.map(tab => samePath(tab.path, path) && !tab.revision && tab.diff === undefined
    ? { ...tab, content, diskVersion: version, encoding, preferredLineEnding: undefined, encodingError: false, isDirty: false, saveError: undefined } : tab);
  useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
  await useWorkspaceStore.getState().fetchLogicalTree();
}

function resolveTabTitles(leftTabs: Tab[], rightTabs: Tab[], rootPath: string | null): { leftTabs: Tab[], rightTabs: Tab[] } {
  const allTabs = [...leftTabs, ...rightTabs];
  const normalTabs = allTabs.filter(t => t.diff === undefined && !t.revision && !t.reverseTree && !t.browser);
  const titleMap = pathTitles(normalTabs.map(tab => tab.path));

  const updateTabs = (tabs: Tab[]) => tabs.map(tab => {
    const newTitle = tab.diff !== undefined || tab.revision || tab.reverseTree || tab.browser ? tab.title : titleMap.get(pathKey(tab.path)) || pathName(tab.path);
    // Git 比较和临时生成的视图不对应外部文件。
    const isExternal = tab.diff === undefined && !tab.revision && !tab.reverseTree && !tab.browser && rootPath ? !isPathInProject(tab.path, rootPath) : false;
    if (tab.title === newTitle && tab.isExternal === isExternal) return tab;
    return { ...tab, title: newTitle, isExternal };
  });

  return {
    leftTabs: updateTabs(leftTabs),
    rightTabs: updateTabs(rightTabs)
  };
}

function sortTabs(tabs: Tab[]) {
  const pinned = tabs.filter(t => t.isPinned);
  const unpinned = tabs.filter(t => !t.isPinned);
  return [...pinned, ...unpinned];
}

const isPathInProject = isWithinPath;
let projectVersion = 0;
let treeStatusRequest = 0;
let logicalTreeRequest = 0;
const logicalTreeRefreshes = new Map<number, { pending: boolean; request: Promise<void> }>();
const directoryRequests = new Map<string, Promise<TreeLocationEntry[] | undefined>>();
const loadedDirectories = new Set<string>();
const directoryFollowups = new Map<string, Promise<TreeLocationEntry[] | undefined>>();

function invalidateProjectRequests() {
  loadedDirectories.clear();
  return ++projectVersion;
}

function invalidateDirectorySubtree(version: number, path: string, keepRootRequest = false) {
  const key = `${version}:false:${pathKey(path)}`;
  const prefix = key.endsWith("/") ? key : `${key}/`;
  for (const cache of [loadedDirectories, directoryRequests, directoryFollowups]) {
    for (const candidate of cache.keys()) {
      if (candidate === key ? !keepRootRequest : candidate.startsWith(prefix)) cache.delete(candidate);
    }
  }
}

const preserveLoadedChildren = (previous: FileTreeEntry[], incoming: FileTreeEntry[], onRemove?: (path: string) => void): FileTreeEntry[] => {
  const existing = new Map(previous.map(node => [pathKey(node.id), node]));
  const next = incoming.map(node => {
    const key = pathKey(node.id);
    const old = existing.get(key);
    if (!Array.isArray(node.children) || node.missing) return node;
    existing.delete(key);
    // 浅层列表中的空数组是占位，保留已有子节点及读取状态。
    return old?.children && node.children.length === 0
      ? { ...node, children: old.children, directoryReadState: old.directoryReadState } : node;
  });
  if (onRemove) {
    for (const node of existing.values()) {
      if (Array.isArray(node.children)) onRemove(node.id);
    }
  }
  return previous.length === next.length && next.every((node, i) => {
    const old = previous[i];
    return old.id === node.id && old.name === node.name && old.isLeaf === node.isLeaf
      && old.missing === node.missing && old.directoryReadState === node.directoryReadState
      && (old.children === node.children
        || (old.children?.length === 0 && node.children?.length === 0));
  }) ? previous : next;
};

function normalizePhysicalEntries(entries: FileTreeEntry[]): FileTreeEntry[] {
  return entries.map(entry => ({
    ...entry,
    id: normalizePath(entry.id),
    ...(entry.children && { children: normalizePhysicalEntries(entry.children) }),
  }));
}

function migrateTreeOpenState(saved: WorkspaceState["projectTreeOpenState"]) {
  const next: WorkspaceState["projectTreeOpenState"] = {};
  for (const [project, { physical, logical }] of Object.entries(saved)) {
    if (logical) next[project] = { ...next[project], logical };
    if (!physical) continue;
    const key = pathKey(project);
    const nodes = next[key]?.physical ?? {};
    for (const [id, open] of Object.entries(physical)) {
      // 混用分隔符的旧条目可能是折叠后遗留的别名，不能据此恢复展开。
      if (open && /^(?:[a-z]:|[/\\]{2})/i.test(id) && id.includes("/") && id.includes("\\")) continue;
      const nodeKey = pathKey(id);
      nodes[nodeKey] = (nodes[nodeKey] ?? true) && open;
    }
    next[key] = { ...next[key], physical: nodes };
  }
  return next;
}

// 保留未变化的分支，使刷新仅替换受影响的目录。
function updateDirectory(
  nodes: FileTreeEntry[], path: string, update: (node: FileTreeEntry) => FileTreeEntry,
): FileTreeEntry[] | undefined {
  let matched = false;
  let changed = false;
  const next = nodes.map(node => {
    if (!Array.isArray(node.children) || node.missing) return node;
    if (samePath(node.id, path)) {
      matched = true;
      const updated = update(node);
      if (updated !== node) changed = true;
      return updated;
    }
    const children = node.children.length ? updateDirectory(node.children, path, update) : undefined;
    if (!children) return node;
    matched = true;
    if (children === node.children) return node;
    changed = true;
    return { ...node, children };
  });
  return changed ? next : matched ? nodes : undefined;
}

function hasPhysicalDirectory(nodes: FileTreeEntry[], path: string): boolean {
  return nodes.some(node => Array.isArray(node.children) && !node.missing
    && (samePath(path, node.id) || (isWithinPath(path, node.id) && hasPhysicalDirectory(node.children, path))));
}

interface WorkspaceState {
  remoteLabel: string | null;
  disconnectRemote: () => Promise<void>;
  rootPath: string | null;
  watchedRootPath: string | null;
  partitionSearchPaths: string[] | null;
  setPartitionSearchPaths: (paths: string[] | null) => void;
  searchScopePath: string | null;
  setSearchScopePath: (path: string | null) => void;
  fileTreeData: FileTreeEntry[];
  rootDirectoryReadState: "missing" | "failed" | null;
  treeStatuses: Record<string, TreeFileStatus>;
  refreshTreeStatuses: () => Promise<void>;
  logicalTreeData: FileTreeEntry[];
  hiddenLogicalFiles: HiddenLogicalFiles;
  indexRevision: number;
  sidebarMode: SidebarMode;
  recentProjects: string[];
  projectPinnedTabs: Record<string, { left: Tab[]; right: Tab[] }>;
  projectSessions: Record<string, ProjectSession>;
  projectTreeOpenState: Record<string, Partial<Record<"physical" | "logical", Record<string, boolean>>>>;
  setTreeNodeOpen: (project: string, mode: "physical" | "logical", id: string, open: boolean) => void;
  pinnedTabsRestored: boolean;
  restorePinnedTabs: (signal?: AbortSignal) => Promise<void>;

  leftTabs: Tab[];
  rightTabs: Tab[];
  activeLeftTabId: string | null;
  activeRightTabId: string | null;

  focusedPane: PaneType;
  isSplitMode: boolean;

  locateSignal: number;
  locatePath: string | null;
  locateGitFile: { root: string; path: string } | null;
  locateSidebarMode: SidebarMode | null;
  editorJump: { path: string; line: number; pane: PaneType; from?: number; to?: number; column?: number } | null;
  graphLocation: { path: string; line: number; pane: PaneType } | null;
  locateGraph: (path: string, line: number, pane: PaneType) => void;
  triggerLocate: (path?: string, gitFile?: { root: string; path: string }, mode?: SidebarMode) => void;

  navHistory: Array<{ path: string; pos: number }>;
  navIndex: number;
  pushNavLocation: (path: string, pos: number) => void;
  navigateHistory: (direction: "back" | "forward") => Promise<void>;

  loadDirectory: (path: string, logical?: boolean, refresh?: boolean) => Promise<TreeLocationEntry[] | undefined>;
  setProject: (path: string, options?: { silent?: boolean; signal?: AbortSignal }) => Promise<boolean>;
  closeProject: () => Promise<void>;
  setSidebarMode: (mode: SidebarMode) => void;
  fetchLogicalTree: () => Promise<void>;
  createLogicalFolder: (name: string) => Promise<void>;
  moveLogicalNode: (paths: string[], newType: string, graphEntries?: { category: string; path: string }[]) => Promise<void>;
  deletePhysicalEntry: (path: string) => Promise<void>;
  movePhysicalEntry: (sourcePath: string, targetDir: string, name?: string, opts?: TransferOptions, history?: FileOperationHistory) => Promise<boolean>;
  renamePhysicalEntry: (path: string, name: string, history: FileOperationHistory) => Promise<boolean>;
  copyFileToPhysical: (sourcePath: string, targetDir: string, opts?: TransferOptions) => Promise<void>;
  createPhysicalFile: (path: string) => Promise<void>;
  createPhysicalFolder: (path: string) => Promise<void>;

  openTab: (tab: Tab, options?: { background?: boolean; pane?: PaneType }) => void;
  returnFromRevision: (root: string) => void;
  closeTab: (id: string, pane: PaneType) => void;
  closeOtherTabs: (id: string, pane: PaneType) => void;
  closeLeftTabs: (id: string, pane: PaneType) => void;
  closeRightTabs: (id: string, pane: PaneType) => void;
  setActiveTab: (id: string | null, pane: PaneType) => void;
  updateTabContent: (id: string, content: string, pane: PaneType) => void;
  setMarkdownMode: (id: string, pane: PaneType, mode: NonNullable<Tab["markdownMode"]>) => void;
  toggleTabPin: (id: string, pane: PaneType) => void;

  splitRight: (id: string, sourcePane: PaneType) => void;
  closeSplit: () => void;
  setFocusedPane: (pane: PaneType) => void;

  reorderTabs: (pane: PaneType, oldIndex: number, newIndex: number) => void;
  moveTabAcrossPanes: (tabId: string, sourcePane: PaneType, targetPane: PaneType, newIndex: number) => void;
}

function resolveActiveTabAfterRemoval(tabs: Tab[], activeId: string | null): string | null {
  if (activeId === null || tabs.some(tab => tab.id === activeId)) return activeId;
  return tabs[tabs.length - 1]?.id ?? null;
}

const resolveSplitMode = (
  isSplitMode: boolean,
  leftTabs: Tab[],
  rightTabs: Tab[],
  activeLeftTabId: string | null,
  activeRightTabId: string | null,
  focusedPane: PaneType,
  rootPath: string | null
) => {
  let finalLeft = leftTabs;
  let finalRight = rightTabs;
  let finalActiveLeft = activeLeftTabId;
  let finalActiveRight = activeRightTabId;
  let finalSplit = isSplitMode;
  let finalFocused = focusedPane;

  if (isSplitMode) {
    if (leftTabs.length === 0 && rightTabs.length > 0) {
      finalLeft = rightTabs;
      finalRight = [];
      finalActiveLeft = activeRightTabId;
      finalActiveRight = null;
      finalSplit = false;
      finalFocused = "left";
    } else if (rightTabs.length === 0) {
      finalRight = [];
      finalActiveRight = null;
      finalSplit = false;
      finalFocused = "left";
    }
  }

  const resolved = resolveTabTitles(finalLeft, finalRight, rootPath);

  return {
    leftTabs: resolved.leftTabs,
    rightTabs: resolved.rightTabs,
    activeLeftTabId: finalActiveLeft,
    activeRightTabId: finalActiveRight,
    isSplitMode: finalSplit,
    focusedPane: finalFocused,
  };
};

function createMovedPathMapper(moved: MoveOutcome["moved"]) {
  return (path: string) => {
    const normalized = normalizePath(path);
    const entry = moved.find(({ source, subtree }) => subtree ? isWithinPath(path, source) : samePath(path, source));
    if (!entry) return path;
    const suffix = normalized.slice(normalizePath(entry.source).length);
    return entry.target + (entry.target.includes("\\") ? suffix.replace(/\//g, "\\") : suffix);
  };
}

function remapMovedTabs(
  state: Pick<WorkspaceState, "activeLeftTabId" | "activeRightTabId" | "leftTabs" | "rightTabs" | "rootPath">,
  remap: (path: string) => string,
) {
  let { activeLeftTabId, activeRightTabId } = state;
  const remapTab = (tab: Tab): Tab => {
    const path = remap(tab.path);
    return { ...tab, id: remap(tab.id), path,
      title: path !== tab.path && !tab.diff && !tab.revision ? pathName(path) : tab.title };
  };
  const dedupe = (tabs: Tab[]) => {
    const result: Tab[] = [];
    for (const tab of tabs.map(remapTab)) {
      const duplicate = !tab.diff && !tab.revision && !tab.browser && !tab.reverseTree
        ? result.find(existing => !existing.diff && !existing.revision && !existing.browser && !existing.reverseTree && samePath(existing.path, tab.path))
        : undefined;
      if (!duplicate) { result.push(tab); continue; }
      const keep = tab.isDirty ? tab : duplicate;
      const remove = keep === tab ? duplicate : tab;
      Object.assign(duplicate, keep, { id: duplicate.id, path: tab.path, title: pathName(tab.path) });
      if (activeLeftTabId === remove.id) activeLeftTabId = duplicate.id;
      if (activeRightTabId === remove.id) activeRightTabId = duplicate.id;
    }
    return result;
  };
  const nextLeft = dedupe(state.leftTabs);
  const nextRight = dedupe(state.rightTabs);
  const resolved = resolveTabTitles(nextLeft, nextRight, state.rootPath);
  return {
    ...resolved,
    activeLeftTabId: activeLeftTabId && remap(activeLeftTabId),
    activeRightTabId: activeRightTabId && remap(activeRightTabId),
  };
}

export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set, get) => {
      let historyRequest = 0;
      const setTabs = (update: (state: WorkspaceState) => Partial<WorkspaceState>) => {
        flushEditorContent();
        set(update);
      };
      let confirmingDatabaseClose = false;
      const closeTabs = (update: (state: WorkspaceState) => Partial<WorkspaceState>, approved = new Set<DatabaseEditorActions>()) => {
        flushEditorContent();
        const state = get();
        const next = update(state);
        const remaining = [...(next.leftTabs ?? state.leftTabs), ...(next.rightTabs ?? state.rightTabs)];
        const orphaned = [...state.leftTabs, ...state.rightTabs].find(tab => isFileConflict(tab.saveError)
          && !remaining.some(item => samePath(item.path, tab.path) && isEditableFile(item)));
        if (orphaned) {
          showError(`请先处理「${orphaned.title}」的保存冲突，再关闭标签页。`);
          return;
        }
        const database = (["left", "right"] as const).flatMap(pane => {
          const key = pane === "left" ? "leftTabs" : "rightTabs";
          const kept = new Set((next[key] ?? state[key]).map(tab => tab.id));
          return [...databaseEditors[pane]].filter(([id, editor]) => !kept.has(id)
            && !approved.has(editor) && (editor.dirty() || editor.busy()));
        })[0]?.[1];
        if (database) {
          if (confirmingDatabaseClose) return;
          confirmingDatabaseClose = true;
          void confirmDatabaseChanges(database, "关闭或移动标签页前，是否保存当前修改？").then(confirmed => {
            confirmingDatabaseClose = false;
            if (confirmed) {
              approved.add(database);
              closeTabs(update, approved);
            }
          });
          return;
        }
        set(next);
      };
      const closePaneTabs = (id: string, pane: PaneType, scope: "single" | "others" | "left" | "right") =>
        closeTabs(state => {
          const isLeft = pane === "left";
          const tabs = isLeft ? state.leftTabs : state.rightTabs;
          const activeId = isLeft ? state.activeLeftTabId : state.activeRightTabId;
          const index = tabs.findIndex(tab => tab.id === id);
          let remaining: Tab[];
          let nextActiveId = activeId;

          if (scope === "single") {
            remaining = tabs.filter(tab => tab.id !== id);
            if (activeId === id && index !== -1) {
              nextActiveId = remaining[index]?.id ?? remaining[index - 1]?.id ?? null;
            }
          } else {
            if (index === -1) return state;
            remaining = tabs.filter((tab, position) =>
              tab.isPinned
              || (scope === "others" && tab.id === id)
              || (scope === "left" && position >= index)
              || (scope === "right" && position <= index));
            if (scope === "others" || !remaining.some(tab => tab.id === activeId)) {
              nextActiveId = id;
            }
          }

          return resolveSplitMode(
            state.isSplitMode,
            isLeft ? remaining : state.leftTabs,
            isLeft ? state.rightTabs : remaining,
            isLeft ? nextActiveId : state.activeLeftTabId,
            isLeft ? state.activeRightTabId : nextActiveId,
            state.focusedPane,
            state.rootPath
          );
        });
      return ({
      rootPath: null,
      watchedRootPath: null,
      partitionSearchPaths: null,
      setPartitionSearchPaths: (paths) => set({ partitionSearchPaths: paths }),
      searchScopePath: null,
      setSearchScopePath: (path) => set({ searchScopePath: path }),
      remoteLabel: null,
      disconnectRemote: async () => {
        const root = get().rootPath;
        if (!isRemotePath(root)) return;
        await flushPendingWrites();
        const { id } = remotePath(root);
        const prefix = `sftp://${id}/`;
        for (const session of useTerminalStore.getState().sessions) {
          if (session.remoteId === id) useTerminalStore.getState().removeSession(session.id);
        }
        for (const [key, entry] of saves) if (entry.path.startsWith(prefix)) { entry.schedule.cancel(); saves.delete(key); }
        invalidateProjectRequests();
        set(state => {
          const leftTabs = state.leftTabs.filter(tab => !tab.path.startsWith(prefix));
          const rightTabs = state.rightTabs.filter(tab => !tab.path.startsWith(prefix));
          return { rootPath: null, watchedRootPath: null, remoteLabel: null, fileTreeData: [], rootDirectoryReadState: null, treeStatuses: {}, logicalTreeData: [], hiddenLogicalFiles: [],
            ...resolveSplitMode(state.isSplitMode, leftTabs, rightTabs, leftTabs[leftTabs.length - 1]?.id ?? null, rightTabs[rightTabs.length - 1]?.id ?? null, state.focusedPane, null) };
        });
        await tauriInvoke("close_remote", { id });
      },
      fileTreeData: [],
      rootDirectoryReadState: null,
      treeStatuses: {},
      refreshTreeStatuses: async () => {
        const root = get().rootPath;
        const version = projectVersion;
        const request = ++treeStatusRequest;
        if (!root || isRemotePath(root)) return;
        try {
          const entries = await gitApi.treeStatus(root);
          if (version === projectVersion && request === treeStatusRequest && get().rootPath === root)
            set({ treeStatuses: buildTreeStatuses(entries, root) });
        } catch (error) { console.error("Failed to load tree status:", error); }
      },
      logicalTreeData: [],
      hiddenLogicalFiles: [],
      indexRevision: 0,
      sidebarMode: "physical",
      recentProjects: [],
      projectPinnedTabs: {},
      projectSessions: {},
      projectTreeOpenState: {},
      setTreeNodeOpen: (project, mode, id, open) => set(state => {
        if (state.rootPath !== project) return state;
        const key = mode === "physical" ? pathKey(project) : normalizePath(project);
        const projectState = state.projectTreeOpenState[key] ?? {};
        const nodes = { ...projectState[mode] };
        const nodeKey = mode === "physical" ? pathKey(id) : id;
        if (open) nodes[nodeKey] = true;
        else delete nodes[nodeKey];
        return { projectTreeOpenState: { ...state.projectTreeOpenState,
          [key]: { ...projectState, [mode]: nodes } } };
      }),
      pinnedTabsRestored: false,
      restorePinnedTabs: async (signal) => {
        const root = get().rootPath;
        const version = projectVersion;
        if (isSnapshot || !root || get().pinnedTabsRestored) return;
        const session = get().projectSessions[savedPathKey(root)];
        const saved = session ?? get().projectPinnedTabs[normalizePath(root)] ?? { left: [], right: [] };
        const restore = async (tabs: Tab[]) => (await Promise.all(tabs.filter(tab => !isAndroidMediaCacheTab(tab)).map(async tab => {
          try {
            const snapshot = tab.browser || tab.reverseTree || tab.revision || tab.diff !== undefined || tab.path === MUSIC_HOME || tab.path === VIDEO_HOME
              ? { content: tab.content, version: undefined, encoding: undefined, encodingError: undefined }
              : await fsApi.readEditableFileSnapshot(tab.path, manualEncoding(tab.encoding));
            return { ...tab, content: snapshot.content, diskVersion: snapshot.version, encoding: snapshot.encoding, encodingError: snapshot.encodingError, isPinned: session ? !!tab.isPinned : true, isDirty: false, saveError: undefined,
              suppressInitialDownloads: !!tab.browser };
          } catch (error) {
            console.error("Failed to restore pinned tab:", tab.path, error);
            return null;
          }
        }))).filter((tab): tab is NonNullable<typeof tab> => tab !== null);
        const [left, right] = await Promise.all([restore(saved.left), restore(saved.right)]);
        if (signal?.aborted || get().rootPath !== root || projectVersion !== version) return;
        set(state => {
          // 浏览器可能从另一项目保留在不同栏，恢复会话时优先复用现有实例。
          const browserIds = new Set([...state.leftTabs, ...state.rightTabs]
            .filter(tab => tab.browser).map(tab => tab.id));
          const merge = (current: Tab[], restored: Tab[]) => sortTabs([...current.map(tab =>
            restored.some(item => item.id === tab.id) ? { ...tab, isPinned: restored.find(item => item.id === tab.id)!.isPinned } : tab),
            ...restored.filter(tab => {
              if (current.some(item => item.id === tab.id)) return false;
              if (tab.browser) {
                if (browserIds.has(tab.id)) return false;
                browserIds.add(tab.id);
              }
              return true;
            })]);
          const leftTabs = merge(state.leftTabs, left);
          const rightTabs = merge(state.rightTabs, right);
          const restoreActiveTab = (tabs: Tab[], currentId: string | null, savedId: string | null | undefined, savedTabs?: Tab[]) => {
            if (currentId !== null) return currentId;
            if (savedId === null && savedTabs?.length === 1 && tabs.length === 1
              && savedTabs[0].id === tabs[0].id && tabs[0].browser?.url === MIRROR_HOME) return null;
            return tabs.find(tab => tab.id === savedId)?.id ?? tabs[0]?.id ?? null;
          };
          return { ...resolveSplitMode(state.isSplitMode || rightTabs.length > 0, leftTabs, rightTabs,
            restoreActiveTab(leftTabs, state.activeLeftTabId, session?.activeLeft, session?.left),
            restoreActiveTab(rightTabs, state.activeRightTabId, session?.activeRight, session?.right), session?.focusedPane ?? state.focusedPane, state.rootPath),
            sidebarMode: session?.sidebarMode ?? state.sidebarMode,
            pinnedTabsRestored: true };
        });
      },

      leftTabs: [],
      rightTabs: [],
      activeLeftTabId: null,
      activeRightTabId: null,

      focusedPane: "left",
      isSplitMode: false,

      locateSignal: 0,
      locatePath: null,
      locateGitFile: null,
      locateSidebarMode: null,
      editorJump: null,
      graphLocation: null,
      locateGraph: (path, line, pane) => set(state => ({ graphLocation: { path, line, pane }, editorJump: { path, line, pane }, focusedPane: pane, locatePath: null, locateGitFile: null, locateSidebarMode: null, locateSignal: state.locateSignal + 1 })),
      triggerLocate: (path, gitFile, mode) => set(state => ({ locatePath: path ?? null, locateGitFile: gitFile ?? null, locateSidebarMode: mode ?? null, locateSignal: state.locateSignal + 1 })),

      navHistory: [],
      navIndex: -1,

      pushNavLocation: (path, pos) => set(state => {
        const last = state.navHistory[state.navIndex];
        if (last && samePath(last.path, path) && Math.abs(last.pos - pos) < 15) return state;

        const newHistory = state.navHistory.slice(0, state.navIndex + 1);
        newHistory.push({ path, pos });
        if (newHistory.length > 50) newHistory.shift();
        return { navHistory: newHistory, navIndex: newHistory.length - 1 };
      }),

      navigateHistory: async (direction) => {
        const state = get();
        const newIndex = state.navIndex + (direction === "back" ? -1 : 1);
        const target = state.navHistory[newIndex];
        if (!target) return;
        const request = ++historyRequest;
        const version = projectVersion;
        const findTab = (current: WorkspaceState) => {
          const match = (tabs: Tab[]) => tabs.find(tab => samePath(tab.path, target.path)
            && !tab.browser && !tab.revision && !tab.reverseTree && tab.diff === undefined);
          const left = match(current.leftTabs);
          const right = current.isSplitMode ? match(current.rightTabs) : undefined;
          if (right && (current.focusedPane === "right" || !left)) return { tab: right, pane: "right" as const };
          if (left) return { tab: left, pane: "left" as const };
        };
        set({ navIndex: newIndex });

        let destination = findTab(get());
        if (!destination) {
          const snapshot = await fsApi.readEditableFileSnapshot(target.path).catch(() => null);
          const current = get();
          if (request !== historyRequest || version !== projectVersion || current.navHistory !== state.navHistory) return;
          destination = findTab(current);
          if (!destination) {
            if (!snapshot) return;
            const pane = current.isSplitMode ? current.focusedPane : "left";
            current.openTab({
              id: target.path, path: target.path, title: pathName(target.path),
              content: snapshot.content, diskVersion: snapshot.version, encoding: snapshot.encoding, encodingError: snapshot.encodingError, isDirty: false,
            }, { pane });
            destination = findTab(get());
            if (!destination) return;
          }
        }

        const { tab, pane } = destination;
        get().setActiveTab(tab.id, pane);
        set({ editorJump: { path: tab.path, pane, line: 1, from: target.pos, to: target.pos } });
      },

      loadDirectory: async (path, logical = false, refresh = false) => {
        const version = projectVersion;
        const key = `${version}:${logical}:${pathKey(path)}`;
        const pending = directoryRequests.get(key);
        if (pending) {
          if (!refresh) return pending;
          // 修改操作需要修改后的目录列表，不能使用更早且仍在进行中的结果。
          let followup = directoryFollowups.get(key);
          if (!followup) {
            followup = pending.then(() => {
              if (version !== projectVersion || directoryFollowups.get(key) !== followup) return;
              directoryFollowups.delete(key);
              return get().loadDirectory(path, logical, true);
            });
            directoryFollowups.set(key, followup);
          }
          return followup;
        }
        if (!refresh && loadedDirectories.has(key)) return;
        const { rootPath, fileTreeData } = get();
        const isRoot = !logical && !!rootPath && samePath(path, rootPath);
        if (!logical) {
          if (!rootPath || (!isRoot && !hasPhysicalDirectory(fileTreeData, path))) return;
        }
        const isCurrent = () => version === projectVersion && directoryRequests.get(key) === request;
        const request: Promise<TreeLocationEntry[] | undefined> = Promise.resolve().then(async () => {
          try {
            if (!isCurrent()) return;
            const entries = await (isRoot ? fsApi.readWorkspaceRoot(path) : fsApi.readDirectory(path));
            if (!isCurrent()) return;
            const state = get();
            if (entries === null) {
              loadedDirectories.delete(key);
              if (state.rootDirectoryReadState !== "missing") {
                // 保留根目录本次刷新及已排队的重试，丢弃旧目录下的请求。
                invalidateDirectorySubtree(version, path, true);
                set({ fileTreeData: [], rootDirectoryReadState: "missing" });
              }
              return;
            }
            const children = logical ? entries : normalizePhysicalEntries(entries);
            const onRemove = logical ? undefined : (removed: string) => invalidateDirectorySubtree(version, removed);
            const previous = logical ? state.logicalTreeData : state.fileTreeData;
            const directoryReadState = !logical && !children.length ? "empty" : undefined;
            const next = isRoot
              ? preserveLoadedChildren(previous, children, onRemove)
              : updateDirectory(previous, path, node => {
                const updated = preserveLoadedChildren(node.children ?? [], children, onRemove);
                return updated === node.children && directoryReadState === node.directoryReadState
                  ? node : { ...node, children: updated, directoryReadState };
              });
            if (next && (next !== previous || (isRoot && state.rootDirectoryReadState !== null))) {
              set(logical ? { logicalTreeData: next } : isRoot
                ? { fileTreeData: next, rootDirectoryReadState: null } : { fileTreeData: next });
            }
            if (next && isCurrent()) loadedDirectories.add(key);
            return children;
          } catch (error) {
            if (!isCurrent()) return;
            loadedDirectories.delete(key);
            console.error("Failed to load directory:", path, error);
            if (isRoot) {
              if (get().rootDirectoryReadState !== "failed") set({ rootDirectoryReadState: "failed" });
            } else if (!logical) {
              const { fileTreeData } = get();
              const next = updateDirectory(fileTreeData, path, node => node.directoryReadState === "failed"
                ? node : { ...node, directoryReadState: "failed" });
              if (next && next !== fileTreeData) set({ fileTreeData: next });
            }
          } finally {
            if (directoryRequests.get(key) === request) directoryRequests.delete(key);
          }
        });
        directoryRequests.set(key, request);
        return request;
      },

      closeProject: async () => {
        const path = get().rootPath;
        if (!path) return;
        if (!await confirmOpenDatabaseChanges()) return;
        await flushPendingWrites();
        set(state => ({ projectPinnedTabs: pinnedTabsByProject(state), projectSessions: sessionsByProject(state) }));
        if (isRemotePath(get().rootPath)) await get().disconnectRemote();
        for (const session of useTerminalStore.getState().sessions) {
          useTerminalStore.getState().removeSession(session.id);
        }
        invalidateProjectRequests();
        set({
          rootPath: null, watchedRootPath: null, remoteLabel: null, fileTreeData: [], rootDirectoryReadState: null, treeStatuses: {}, logicalTreeData: [], hiddenLogicalFiles: [],
          searchScopePath: null, partitionSearchPaths: null, sidebarMode: "physical", pinnedTabsRestored: false,
          leftTabs: [], rightTabs: [], activeLeftTabId: null, activeRightTabId: null,
          focusedPane: "left", isSplitMode: false, navHistory: [], navIndex: -1,
          editorJump: null, graphLocation: null,
          locateSignal: 0, locatePath: null, locateGitFile: null, locateSidebarMode: null,
        });
        useLayoutStore.setState({ leftSidebarVisible: false, rightSidebarVisible: false, bottomPanelVisible: false });
        if (isTauri()) await tauriInvoke("close_project_instance", { path });
      },

      setProject: async (path, { silent = false, signal } = {}) => {
        if (get().rootPath !== path && !await confirmOpenDatabaseChanges()) return false;
        if (isRemotePath(path) && (!isRemotePath(get().rootPath) || remotePath(get().rootPath!).id !== remotePath(path).id)) {
          try {
            const result = await tauriInvoke<{ trusted: boolean }>("reconnect_remote", { id: remotePath(path).id });
            if (signal?.aborted) {
              await tauriInvoke("close_remote", { id: remotePath(path).id });
              return false;
            }
            if (!result.trusted) throw new Error("SFTP operation failed; check connection, path and permissions");
          } catch (error) {
            if (silent) console.error("Failed to reconnect to project:", error);
            else showError(String(error));
            return false;
          }
        }
        try { await flushPendingWrites(); } catch (error) { showError(String(error)); return false; }
        if (signal?.aborted) return false;
        let version = invalidateProjectRequests();
        try {
          const treeData = normalizePhysicalEntries(await fsApi.readDirectory(path));
          if (signal?.aborted || version !== projectVersion) return false;
          if (isTauri() && !isSnapshot && !isRemotePath(path)
            && !await tauriInvoke<boolean>("register_project_instance", { path })) return false;
          if (isRemotePath(get().rootPath) && (!isRemotePath(path) || remotePath(get().rootPath!).id !== remotePath(path).id)) {
            set(state => ({ projectPinnedTabs: pinnedTabsByProject(state), projectSessions: sessionsByProject(state) }));
            await get().disconnectRemote();
            version = invalidateProjectRequests();
          }

          if (get().rootPath !== path) {
            for (const session of useTerminalStore.getState().sessions) {
              useTerminalStore.getState().removeSession(session.id);
            }
          }

          set(state => {
            const newRecent = isSnapshot ? state.recentProjects : normalizeRecentProjects([path, ...state.recentProjects]);
            const switching = state.rootPath !== path;
            const projectPinnedTabs = pinnedTabsByProject(state);
            const projectSessions = sessionsByProject(state);
            let tabs;
            if (switching) {
              const browserTabs = [...state.leftTabs, ...state.rightTabs]
                .filter(tab => tab.browser)
                .filter((tab, index, all) => all.findIndex(candidate => candidate.id === tab.id) === index);
              const activeBrowserId = [state.activeLeftTabId, state.activeRightTabId]
                .find(id => id && browserTabs.some(tab => tab.id === id)) ?? browserTabs[0]?.id ?? null;
              tabs = resolveSplitMode(false, browserTabs, [], activeBrowserId, null, "left", path);
            } else {
              tabs = resolveTabTitles(state.leftTabs, state.rightTabs, path);
            }
            return { ...tabs, projectPinnedTabs, projectSessions, pinnedTabsRestored: switching ? false : state.pinnedTabsRestored, rootPath: path, watchedRootPath: null, searchScopePath: null, partitionSearchPaths: null, remoteLabel: isRemotePath(path) ? (settingsStorage.getItem(`sftp-label:${remotePath(path).id}`) || remotePath(path).id) : null, sidebarMode: "physical", fileTreeData: treeData, rootDirectoryReadState: null, treeStatuses: {}, logicalTreeData: [], hiddenLogicalFiles: [], recentProjects: newRecent,
              ...(switching && { locateSignal: 0, locatePath: null, locateGitFile: null, locateSidebarMode: null }) };
          });

          const savedLayout = restoreProjectLayout(path);
          await get().restorePinnedTabs(signal);
          if (signal?.aborted || version !== projectVersion) return false;
          if (!savedLayout) useLayoutStore.setState({ leftSidebarVisible: true, bottomPanelVisible: false });

          if (isSnapshot) return true;
          if (isRemotePath(path)) { void get().fetchLogicalTree(); return true; }
          void (async () => {
            try {
              await gitApi.status(path);
              if (!savedLayout && version === projectVersion && get().rootPath === path)
                useLayoutStore.getState().openBottomPanel("git");
            } catch {
              // Git 状态获取失败表示此项目没有可用仓库。
            }
          })();
          void get().refreshTreeStatuses();
          // 立即显示文件夹，并在后台索引 Markdown。
          void (async () => {
            await fsApi.initProjectDb(path);
            if (version !== projectVersion) return;
            void refreshOpenFiles([path]).then(() => {
              if (version === projectVersion) set({ watchedRootPath: path });
            }).catch(error => console.error("Failed to verify watched files:", error));
            await get().fetchLogicalTree();
            await fsApi.syncProjectIndex(path);
            if (version === projectVersion) await get().fetchLogicalTree();
          })().catch(error => console.error("Failed to index project:", error));
          return true;
        } catch (error) {
          console.error("Failed to set project:", error);
          return false;
        }
      },

      setSidebarMode: (mode) => set({ sidebarMode: mode, partitionSearchPaths: null }),

      fetchLogicalTree: async () => {
        if (isSnapshot) return;
        const version = projectVersion;
        const existing = logicalTreeRefreshes.get(version);
        if (existing) { existing.pending = true; return existing.request; }
        const delay = new Promise<void>(resolve => setTimeout(resolve, 40));
        const request = delay.then(async () => {
          try {
            do {
              refresh.pending = false;
              if (version !== projectVersion) return;
              const request = ++logicalTreeRequest;
              const [data, hiddenLogicalFiles] = await Promise.all([fsApi.getLogicalTree(), fsApi.getHiddenLogicalFiles()]);
              if (version !== projectVersion || request !== logicalTreeRequest) return;
              for (const key of loadedDirectories) {
                if (key.startsWith(`${version}:true:`)) loadedDirectories.delete(key);
              }
              set(state => ({ logicalTreeData: data, hiddenLogicalFiles, indexRevision: state.indexRevision + 1 }));
              window.dispatchEvent(new Event("nexusdesk-logical-data-changed"));
            } while (refresh.pending);
          } finally {
            logicalTreeRefreshes.delete(version);
          }
        }).catch(error => console.error("Failed to fetch logical tree:", error));
        const refresh = { pending: false, request };
        logicalTreeRefreshes.set(version, refresh);
        return request;
      },

      createLogicalFolder: async (name) => {
        const version = projectVersion;
        await fsApi.createLogicalFolder(name);
        if (version === projectVersion) await get().fetchLogicalTree();
      },

      moveLogicalNode: async (paths, newType, graphEntries = []) => {
        const version = projectVersion;
        try {
          await flushPendingWrites();
          if (version !== projectVersion) return;
          const targets = new Set(paths.map(pathKey));
          const sourceEntries = graphEntries.filter(entry => targets.has(pathKey(entry.path)));
          await fsApi.setLogicalReferences(paths, newType, sourceEntries);
          if (version === projectVersion) await get().fetchLogicalTree();
        } catch (error) {
          if (version === projectVersion) showError(`Reference failed: ${String(error)}`);
        }
      },

      deletePhysicalEntry: async (path) => {
        const afterDelete = async () => {
          const contains = (candidate: string) => isWithinPath(candidate, path);
          for (const [key, entry] of saves) {
            if (contains(entry.path)) {
              entry.schedule.cancel();
              saves.delete(key);
            }
          }
          set(state => {
            const leftTabs = state.leftTabs.filter(tab => !contains(tab.path));
            const rightTabs = state.rightTabs.filter(tab => !contains(tab.path));
            return {
              ...resolveTabTitles(leftTabs, rightTabs, state.rootPath),
              activeLeftTabId: resolveActiveTabAfterRemoval(leftTabs, state.activeLeftTabId),
              activeRightTabId: resolveActiveTabAfterRemoval(rightTabs, state.activeRightTabId),
            };
          });
          loadedDirectories.clear();
          await get().loadDirectory(parentPath(path), false, true);
          await get().fetchLogicalTree();
        };
        await flushPendingWrites();
        fileOperationHistory.selectProject(get().rootPath);
        if (isRemotePath(path)) {
          await fsApi.deleteEntry(path);
          fileOperationHistory.clear();
        } else {
          let backup = await tauriInvoke<string>("stash_entry", { path });
          fileOperationHistory.record({
            undo: async () => {
              const version = projectVersion;
              await flushPendingWrites();
              if (version !== projectVersion) throw new Error("工作区已切换");
              const result = await tauriInvoke<MoveOutcome>("restore_stashed_entry", { backup, path });
              if (version !== projectVersion) return;
              if (result.indexWarning) {
                showMessage(result.indexWarning, "文件已恢复，工作区索引未能更新");
              }
              window.dispatchEvent(new Event("nexusdesk:files-moved"));
              loadedDirectories.clear();
              await get().loadDirectory(parentPath(path), false, true);
              await get().fetchLogicalTree();
            },
            redo: async () => {
              await flushPendingWrites();
              backup = await tauriInvoke<string>("stash_entry", { path });
              await afterDelete();
            },
          });
        }
        await afterDelete();
      },

      renamePhysicalEntry: (path, name, history) => get().movePhysicalEntry(path, parentPath(path), name, undefined, history),

      movePhysicalEntry: async (sourcePath, targetDir, name, opts, history = fileOperationHistory) => {
        const version = projectVersion;
        await flushPendingWrites();
        if (version !== projectVersion) throw new Error("工作区已切换");
        const result = name === undefined
          ? await fsApi.moveEntry(sourcePath, targetDir, opts)
          : await fsApi.renameEntry(sourcePath, name, opts);
        const remote = typeof result === "string";
        const target = remote ? result : result.target;
        const moved = remote ? [{ source: sourcePath, target, subtree: true }] : result.moved;
        const error = remote ? null : result.error;
        if (error && !moved.length) throw error;
        if (version !== projectVersion) return !remote && result.indexPending;
        if (!remote && result.linkWarnings.length) {
          showMessage(result.linkWarnings.join("\n"), "部分文件的链接未能更新");
        }
        if (!remote && result.indexWarning) {
          showMessage(result.indexWarning, "文件已移动，工作区索引未能更新");
        }
        history.selectProject(get().rootPath);
        if (error || (opts && (opts.mergeFolders || opts.overwriteAll || opts.overwritePaths?.length || opts.skipAll || opts.skipPaths?.length))) {
          history.clear();
        } else if (moved.length && normalizePath(sourcePath) !== normalizePath(target)) {
          history.record({
            undo: async () => { await get().movePhysicalEntry(target, parentPath(sourcePath), name === undefined ? undefined : sourcePath.split(/[/\\]/).pop()!, undefined, history); },
            redo: async () => { await get().movePhysicalEntry(sourcePath, targetDir, name, undefined, history); },
          });
        }
        const remap = createMovedPathMapper(moved);
        for (const [key, entry] of [...saves]) {
          if (remap(entry.path) !== entry.path) { entry.schedule.cancel(); saves.delete(key); }
        }
        set(state => remapMovedTabs(state, remap));
        window.dispatchEvent(new Event("nexusdesk:files-moved"));
        loadedDirectories.clear();
        await Promise.all([...new Set([parentPath(sourcePath), targetDir])]
          .map(path => get().loadDirectory(path, false, true)));
        await get().fetchLogicalTree();
        if (error) throw error;
        return !remote && result.indexPending;
      },

      copyFileToPhysical: async (sourcePath, targetDir, opts) => {
        await flushPendingWrites();
        await fsApi.copyFileToDir(sourcePath, targetDir, opts);
        await get().loadDirectory(targetDir, false, true);
      },

      createPhysicalFile: async (path) => {
        await fsApi.createPhysicalFile(path);
        await get().loadDirectory(parentPath(path), false, true);
      },

      createPhysicalFolder: async (path) => {
        await fsApi.createPhysicalDir(path);
        await get().loadDirectory(parentPath(path), false, true);
      },

      openTab: (tab, options) =>
        setTabs((state) => {
          const entry = saves.get(pathKey(tab.path));
          if (entry && !tab.revision && !tab.diffReadOnly && (!tab.diffStaged || !!tab.diffIndexVersion) && !tab.readOnly && !tab.browser
            && (entry.error || entry.content !== entry.saved || pendingWrites.has(pathKey(tab.path)))) {
            tab = { ...tab, content: entry.content, diskVersion: entry.version, encoding: entry.encoding, isDirty: true, saveError: entry.error };
          }
          if (tab.diff === undefined && !tab.revision && !tab.reverseTree && !tab.browser && !tab.readOnly) void fsApi.touchFile(tab.path).catch(console.error);
          const pane = options?.pane ?? state.focusedPane;
          const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
          const exists = tabs.find((t) => t.id === tab.id || (tab.diff === undefined && !tab.revision && !tab.reverseTree && !tab.browser
            && t.diff === undefined && !t.revision && !t.reverseTree && !t.browser && samePath(t.path, tab.path)));
          if (!exists && tab.diff === undefined && !tab.revision && !tab.reverseTree && !tab.browser
            && [...state.leftTabs, ...state.rightTabs].some(t => t.autoRefreshTimedOut && samePath(t.path, tab.path))) {
            tab = { ...tab, autoRefreshTimedOut: true };
          }

          if (options?.background) {
            if (exists) return {};
            const newTabs = sortTabs([tab, ...tabs]);
            return resolveTabTitles(
              pane === "left" ? newTabs : state.leftTabs,
              pane === "right" ? newTabs : state.rightTabs,
              state.rootPath,
            );
          }

          if (exists) {
            if (tab.diff !== undefined) {
              const updated = sortTabs([{ ...tab, reloadToken: (exists.reloadToken ?? 0) + 1 }, ...tabs.filter(t => t.id !== tab.id)]);
              const nextLeft = pane === "left" ? updated : state.leftTabs;
              const nextRight = pane === "right" ? updated : state.rightTabs;
              const resolved = resolveTabTitles(nextLeft, nextRight, state.rootPath);
              return { ...resolved, activeLeftTabId: pane === "left" ? tab.id : state.activeLeftTabId, activeRightTabId: pane === "right" ? tab.id : state.activeRightTabId };
            }
            const reorderedTabs = sortTabs([exists, ...tabs.filter(t => t.id !== exists.id)]);
            return pane === "left"
              ? { leftTabs: reorderedTabs, activeLeftTabId: exists.id }
              : { rightTabs: reorderedTabs, activeRightTabId: exists.id };
          }

          const newTabs = sortTabs([tab, ...tabs]);
          const nextLeft = pane === "left" ? newTabs : state.leftTabs;
          const nextRight = pane === "right" ? newTabs : state.rightTabs;
          const resolved = resolveTabTitles(nextLeft, nextRight, state.rootPath);
          return {
            ...resolved,
            activeLeftTabId: pane === "left" ? tab.id : state.activeLeftTabId,
            activeRightTabId: pane === "right" ? tab.id : state.activeRightTabId
          };
        }),

      returnFromRevision: (root) => setTabs(state => {
        const keep = (tab: Tab) => !(tab.revision && tab.id.startsWith(`git-revision:${root}:`));
        const left = state.leftTabs.filter(keep);
        const right = state.rightTabs.filter(keep);
        const activeLeft = resolveActiveTabAfterRemoval(left, state.activeLeftTabId);
        const activeRight = resolveActiveTabAfterRemoval(right, state.activeRightTabId);
        return resolveSplitMode(state.isSplitMode, left, right, activeLeft, activeRight, state.focusedPane, state.rootPath);
      }),

      closeTab: (id, pane) => closePaneTabs(id, pane, "single"),
      closeOtherTabs: (id, pane) => closePaneTabs(id, pane, "others"),
      closeLeftTabs: (id, pane) => closePaneTabs(id, pane, "left"),
      closeRightTabs: (id, pane) => closePaneTabs(id, pane, "right"),

      setActiveTab: (id, pane) =>
        setTabs((state) => {
          if (id !== null) {
            const tab = (pane === "left" ? state.leftTabs : state.rightTabs).find(t => t.id === id);
            if (!tab) return state;
            if (tab.diff === undefined && !tab.revision && !tab.browser) void fsApi.touchFile(tab.path).catch(console.error);
          }
          return pane === "left"
            ? { activeLeftTabId: id, focusedPane: "left" }
            : { activeRightTabId: id, focusedPane: "right" };
        }),

      updateTabContent: (id, content, pane) => {
        if (isSnapshot) return;
        const tabs = pane === "left" ? get().leftTabs : get().rightTabs;
        const tab = tabs.find((t) => t.id === id);
        if (!tab || tab.formatChanging || tab.encodingError || tab.revision || tab.browser || tab.diffReadOnly || (tab.diffStaged && !tab.diffIndexVersion) || tab.readOnly) return;

        if (tab.content === content) return;
        const previousEnding = tab.encoding && !/[\r\n]/.test(content) ? detectLineEnding(tab.content ?? "") : undefined;
        const preferredLineEnding = previousEnding && previousEnding !== "混合" ? previousEnding : tab.preferredLineEnding;
        const key = pathKey(tab.path);
        let entry = saves.get(key);
        const startingEdit = !tab.isDirty && !pendingWrites.has(key);
        if (!entry) {
          entry = { path: tab.path, title: tab.title, pane, content, saved: tab.content, version: tab.diskVersion, encoding: tab.encoding, schedule: debounce(() => saveFile(tab.path), 500, { maxWait: 2000 }) };
          saves.set(key, entry);
        } else if (!tab.isDirty && !pendingWrites.has(key)) {
          entry.saved = tab.content;
          entry.version = tab.diskVersion;
          entry.encoding = tab.encoding;
        }
        if (tab.diffStaged && tab.diffContext && tab.diffIndexVersion) {
          if (startingEdit || !entry.staged) {
            entry.staged = { ...tab.diffContext, version: tab.diffIndexVersion };
          }
        } else {
          entry.staged = undefined;
        }
        entry.content = content;
        const dirty = content !== entry.saved || pendingWrites.has(key) || !!entry.error;
        const updateMatchingTabs = (tabs: Tab[]) => {
          let changed = false;
          const updated = tabs.map(t => {
            if (!samePath(t.path, tab.path) || t.revision || t.diffReadOnly || (t.diffStaged && !t.diffIndexVersion) || t.readOnly || (t.content === content && t.isDirty === dirty && t.saveError === entry.error)) return t;
            changed = true;
            return { ...t, content, preferredLineEnding, isDirty: dirty, saveError: entry.error };
          });
          return changed ? updated : tabs;
        };
        set(state => ({ leftTabs: updateMatchingTabs(state.leftTabs), rightTabs: updateMatchingTabs(state.rightTabs) }));
        if (!isFileConflict(entry.error)) entry.schedule();
      },

      setMarkdownMode: (id, pane, mode) => setTabs(state => pane === "left"
        ? { leftTabs: state.leftTabs.map(tab => tab.id === id ? { ...tab, markdownMode: mode } : tab) }
        : { rightTabs: state.rightTabs.map(tab => tab.id === id ? { ...tab, markdownMode: mode } : tab) }),

      toggleTabPin: (id, pane) => set(state => {
        const isLeft = pane === "left";
        const tabs = isLeft ? state.leftTabs : state.rightTabs;
        const newTabs = sortTabs(tabs.map(t => t.id === id ? { ...t, isPinned: !t.isPinned } : t));
        const resolved = resolveTabTitles(isLeft ? newTabs : state.leftTabs, isLeft ? state.rightTabs : newTabs, state.rootPath);
        return {
          ...resolved
        };
      }),

      splitRight: (id, sourcePane) =>
        setTabs((state) => {
          const sourceTabs = sourcePane === "left" ? state.leftTabs : state.rightTabs;
          const tabToSplit = sourceTabs.find(t => t.id === id);
          if (!tabToSplit) return state;

          const existsInRight = state.rightTabs.find(t => t.id === id);
          if (existsInRight) {
            return { isSplitMode: true, activeRightTabId: id, focusedPane: "right" };
          }

          const nextRight = sortTabs([...state.rightTabs, { ...tabToSplit }]);
          const resolved = resolveTabTitles(state.leftTabs, nextRight, state.rootPath);

          return {
            ...resolved,
            isSplitMode: true,
            activeRightTabId: id,
            focusedPane: "right"
          };
        }),

      closeSplit: () => closeTabs(state => {
        const resolved = resolveTabTitles(state.leftTabs, [], state.rootPath);
        return { ...resolved, isSplitMode: false, activeRightTabId: null, focusedPane: "left" };
      }),

      setFocusedPane: (pane) => set({ focusedPane: pane }),

      reorderTabs: (pane, oldIndex, newIndex) =>
        set((state) => {
          const tabs = pane === "left" ? [...state.leftTabs] : [...state.rightTabs];
          const [moved] = tabs.splice(oldIndex, 1);
          tabs.splice(newIndex, 0, moved);
          const sortedTabs = sortTabs(tabs);
          return pane === "left" ? { leftTabs: sortedTabs } : { rightTabs: sortedTabs };
        }),

      moveTabAcrossPanes: (tabId, sourcePane, targetPane, newIndex) =>
        closeTabs((state) => {
          const sourceTabs = sourcePane === "left" ? [...state.leftTabs] : [...state.rightTabs];
          const targetTabs = targetPane === "left" ? [...state.leftTabs] : [...state.rightTabs];

          const sourceTabIndex = sourceTabs.findIndex(t => t.id === tabId);
          if (sourceTabIndex === -1) return state;

          const [movedTab] = sourceTabs.splice(sourceTabIndex, 1);

          const existingTargetIndex = targetTabs.findIndex(t => t.id === tabId);
          if (existingTargetIndex !== -1) {
            const [existingTab] = targetTabs.splice(existingTargetIndex, 1);
            let insertIndex = newIndex;
            if (existingTargetIndex < newIndex) {
              insertIndex -= 1;
            }
            targetTabs.splice(insertIndex, 0, existingTab);
          } else {
            targetTabs.splice(newIndex, 0, movedTab);
          }

          const sortedTargetTabs = sortTabs(targetTabs);

          const updates: Partial<WorkspaceState> = {};
          if (sourcePane === "left") updates.leftTabs = sourceTabs;
          else updates.rightTabs = sourceTabs;

          if (targetPane === "left") updates.leftTabs = sortedTargetTabs;
          else updates.rightTabs = sortedTargetTabs;

          const activeSourceId = sourcePane === "left" ? state.activeLeftTabId : state.activeRightTabId;
          if (activeSourceId === tabId) {
            const newActiveSourceId = sourceTabs.length > 0 ? sourceTabs[sourceTabs.length - 1].id : null;
            if (sourcePane === "left") updates.activeLeftTabId = newActiveSourceId;
            else updates.activeRightTabId = newActiveSourceId;
          }

          if (targetPane === "left") {
            updates.activeLeftTabId = tabId;
            updates.focusedPane = "left";
          } else {
            updates.activeRightTabId = tabId;
            updates.focusedPane = "right";
          }

          return resolveSplitMode(
            state.isSplitMode,
            updates.leftTabs ?? state.leftTabs,
            updates.rightTabs ?? state.rightTabs,
            updates.activeLeftTabId !== undefined ? updates.activeLeftTabId : state.activeLeftTabId,
            updates.activeRightTabId !== undefined ? updates.activeRightTabId : state.activeRightTabId,
            updates.focusedPane ?? state.focusedPane,
            state.rootPath
          );
        }),
    });
    },
    {
      name: isSnapshot ? "nexusdesk-snapshot-storage" : "nexusdesk-workspace-storage",
      storage: isSnapshot ? undefined : globalJsonStorage,
      merge: (persisted, current) => {
        const saved = persisted as Partial<WorkspaceState> | undefined;
        return { ...current, ...saved,
          recentProjects: normalizeRecentProjects(saved?.recentProjects ?? current.recentProjects),
          projectTreeOpenState: migrateTreeOpenState(saved?.projectTreeOpenState ?? current.projectTreeOpenState) };
      },
      partialize: (state) => ({
        recentProjects: state.recentProjects,
        projectPinnedTabs: pinnedTabsByProject(state),
        projectSessions: sessionsByProject(state),
        projectTreeOpenState: state.projectTreeOpenState,
      }),
    }
  )
);

export interface FileRefreshMetadata {
  verified?: { stamp: string; version: string; verifiedAt: number };
}

const FILE_REFRESH_VERIFICATION_INTERVAL = 60_000;

export async function refreshOpenFiles(paths: string[], options?: {
  signal: AbortSignal;
  exact: boolean;
  metadata?: FileRefreshMetadata;
}) {
  flushEditorContent();
  const unchangedPaths = new Set<string>();
  const root = useWorkspaceStore.getState().rootPath;
  const tabs = [...useWorkspaceStore.getState().leftTabs, ...useWorkspaceStore.getState().rightTabs];
  const matchesPath = options?.exact ? samePath : isWithinPath;
  const openPaths = tabs.filter(t => !t.revision && t.diff === undefined && !isDatabase(t.path)
    && paths.some(p => matchesPath(t.path, p))).map(t => t.path);
  const readPaths = options?.exact ? paths.filter(path => openPaths.some(open => samePath(open, path))) : [...new Set(openPaths)];
  await Promise.all(readPaths.map(async path => {
    const before = tabs.find(t => samePath(t.path, path))!;
    if (before.formatChanging) return;
    const pendingBeforeRead = pendingWrites.get(pathKey(path));
    const versionBeforeRead = saves.get(pathKey(path))?.version;
    const metadata = options?.metadata;
    try {
      const knownVersion = before.isDirty ? versionBeforeRead : before.diskVersion;
      const verified = metadata?.verified;
      const now = performance.now();
      const knownStamp = verified && knownVersion === verified.version
        && now - verified.verifiedAt < FILE_REFRESH_VERIFICATION_INTERVAL ? verified.stamp : undefined;
      const snapshot = await fsApi.inspectFileSnapshot(path, knownVersion, metadata && { knownStamp }, manualEncoding(before.encoding));
      if (options?.signal.aborted || useWorkspaceStore.getState().rootPath !== root) return;
      flushEditorContent();
      // 正在写入时交给保存接口校验；自身保存通知不能被误判为外部冲突。
      const entry = saves.get(pathKey(path));
      if (pendingBeforeRead || pendingWrites.has(pathKey(path)) || pendingFormats.has(pathKey(path)) || entry?.version !== versionBeforeRead) return;
      if (metadata) {
        metadata.verified = snapshot.metadataStamp && snapshot.version
          ? { stamp: snapshot.metadataStamp, version: snapshot.version,
            verifiedAt: knownStamp === snapshot.metadataStamp && verified ? verified.verifiedAt : now }
          : undefined;
      }
      if (snapshot.content === undefined) {
        unchangedPaths.add(pathKey(path));
        return;
      }
      const current = [...useWorkspaceStore.getState().leftTabs, ...useWorkspaceStore.getState().rightTabs].find(t => samePath(t.path, path) && !t.revision && t.diff === undefined);
      if (snapshot.content === (current?.isDirty ? entry?.saved : current?.content)) {
        unchangedPaths.add(pathKey(path));
      }
      if (current?.isDirty) {
        if (!isRemotePath(path) && (entry?.encoding ? snapshot.version !== entry.version
          : snapshot.content !== entry?.saved && snapshot.content !== entry?.content)) markExternalConflict(path);
        return;
      }
      const update = (items: Tab[]) => items.map(t => samePath(t.path, path) && !t.revision && t.diff === undefined && !t.isDirty && t.content === before.content
        && t.diskVersion === before.diskVersion
        ? { ...t, content: snapshot.content, diskVersion: snapshot.version, encoding: snapshot.encoding,
          encodingError: false, preferredLineEnding: undefined } : t);
      useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
    } catch {
      // 删除或读取失败时保留编辑内容，下一轮重新校验正文。
      if (metadata && !options?.signal.aborted) metadata.verified = undefined;
    }
  }));
  return paths.filter(path => !unchangedPaths.has(pathKey(path)));
}

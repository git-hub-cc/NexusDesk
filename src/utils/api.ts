import type { FileTreeEntry } from "@/features/files/utils/fileTree";
import { addInlineDiff, type DiffModel } from "../features/git/utils/gitDiff";
import { invokePathCommand as invoke, isRemotePath } from "../features/workspace/utils/remote";
import { canReadAsText } from "./assets";
import { isSnapshot } from "../features/workspace/utils/snapshot";
import { open } from "@tauri-apps/plugin-dialog";
import { homeDir, join } from "@tauri-apps/api/path";
import { invalidateTreeFiles, readCachedTreeFile } from "../features/files/utils/treeFileCache";
import { resolveGDStudioPlayUrl, searchGDStudio } from "../features/music/utils/gdMusic";
import { getMusicChorus, type MusicChorus } from "../features/music/utils/musicChorus";

export type RelatedFileLink = { path: string; anchor: string; missing: boolean };

export type TreeFileLinks = {
    line: number;
    title: string;
    files: (RelatedFileLink & { label: string })[];
};

export interface MoveOutcome {
    target: string;
    moved: { source: string; target: string; subtree: boolean }[];
    error: string | null;
    indexPending: boolean;
    linkWarnings: string[];
    indexWarning: string | null;
}

export interface TransferOptions {
    mergeFolders?: boolean;
    overwriteAll?: boolean;
    skipAll?: boolean;
    overwritePaths?: string[];
    skipPaths?: string[];
}

export interface SearchResult {
    path: string;
    title: string;
    relativePath: string;
    pathMatchRange?: [number, number] | null;
    snippet: string;
    score: number;
    matchStart?: number | null;
    matchEnd?: number | null;
}

export interface SearchOptions { extensions: string; caseSensitive: boolean; regex: boolean; wholeWord: boolean; includeIgnored: boolean }
export const searchApi = {
    search: (root: string, query: string, requestId: string, options: SearchOptions, paths?: string[]): Promise<SearchResult[]> =>
        invoke("search_everywhere", { root, query, requestId, options, paths }),
    cancel: (requestId: string): Promise<void> => invoke("cancel_search", { requestId }),
};

export interface LocalHistoryEntry { id: number; created_at: number; external: boolean }
export type TextEncoding = "utf8" | "utf8Bom" | "utf16Le" | "utf16Be" | "utf16LeNoBom" | "utf16BeNoBom" | "gb18030";
export interface TextSnapshot { content: string; version?: string; encoding?: TextEncoding; encodingError?: boolean }
export interface TextSaveResult { logicalChanged: boolean; version: string; encoding: TextEncoding }
const musicCovers = new Map<string, Promise<string | null>>();
export interface MusicTrack { id: string; title: string; artist: string; album: string; duration: number; path: string | null; coverPath: string | null }
export type MusicPlaylistTrack = Pick<MusicTrack, "title" | "artist" | "album" | "duration">;
export interface MusicPlaylist { id: string; name: string; trackIds: string[]; trackMetadata?: Record<string, MusicPlaylistTrack> }
export const musicApi = {
    lyric: (id: string): Promise<string | null> => invoke("music_lyric", { id }),
    chorus: (id: string): Promise<MusicChorus | null> =>
        getMusicChorus(id, songId => invoke("music_chorus", { id: songId })),
    coverUrl: (id: string): Promise<string | null> => {
        const cached = musicCovers.get(id);
        if (cached) return cached;
        if (musicCovers.size >= 128) musicCovers.clear();
        const request = invoke<string | null>("music_cover_url", { id }).catch(reason => {
            musicCovers.delete(id);
            throw reason;
        });
        musicCovers.set(id, request);
        return request;
    },
    search: searchGDStudio,
    playUrl: resolveGDStudioPlayUrl,
    download: async (track: Pick<MusicTrack, "id" | "title" | "artist">): Promise<MusicTrack> =>
        invoke("download_music", { ...track, url: await resolveGDStudioPlayUrl(track.id) }),
    local: (): Promise<MusicTrack[]> => invoke("list_local_music"),
    playlists: (): Promise<MusicPlaylist[]> => invoke("list_music_playlists"),
    savePlaylists: (playlists: MusicPlaylist[], expected: MusicPlaylist[]): Promise<void> =>
        invoke("save_music_playlists", { playlists, expected }),
    deleteLocal: (id: string): Promise<void> => invoke("delete_local_music", { id }),
};
export interface VideoToolStatus { ytDlpAvailable: boolean; path: string | null; ffmpegAvailable: boolean }
export interface ManagedSoftware { id: string; name: string }
export interface SoftwarePackage extends ManagedSoftware { version: string }
export interface InstalledSoftware extends SoftwarePackage { bundled: boolean; managed: boolean; builtIn: boolean }
export interface SoftwareInventory {
    installed: InstalledSoftware[];
    available: ManagedSoftware[];
    codexLaunch: { source: "bundled" | "system"; version: string | null } | null;
    listError: string | null;
}
export const softwareApi = {
    inventory: (): Promise<SoftwareInventory> => invoke("managed_software_inventory"),
    search: (query: string): Promise<SoftwarePackage[]> => invoke("managed_software_search", { query }),
    hasStoreSource: (): Promise<boolean> => invoke("managed_software_has_store_source"),
    removeStoreSource: (): Promise<void> => invoke("managed_software_remove_store_source"),
    install: (id: string): Promise<void> => invoke("managed_software_install", { id }),
    uninstall: (id: string): Promise<void> => invoke("managed_software_uninstall", { id }),
};
export interface LocalVideo { path: string; name: string; size: number; modified: number; coverPath: string | null }
export const videoApi = {
    status: (): Promise<VideoToolStatus> => invoke("video_tool_status"),
    local: (): Promise<LocalVideo[]> => invoke("list_local_videos"),
    delete: (path: string): Promise<void> => invoke("delete_local_video", { path }),
    rename: (path: string, name: string): Promise<string> => invoke("rename_local_video", { path, name }),
    download: (url: string, destination: string, requestId: string, overwrite = false): Promise<string> => invoke("download_video", { url, destination, requestId, overwrite }),
    cancelDownload: (requestId: string): Promise<void> => invoke("cancel_video_download", { requestId }),
    convertMkvToMp4: (path: string): Promise<string> => invoke("convert_mkv_to_mp4", { path }),
    cancelMkvToMp4: (path: string): Promise<void> => invoke("cancel_mkv_to_mp4", { path }),
};
export interface GraphCategory { name: string; files: string[]; missingFiles: string[] }
export interface LogicalSyncData { workspace: string; folders: string[]; entries: { path: string; category: string; kind: string }[]; deletedFolders?: string[] }
export interface GraphSyncData { workspace: string; categories: { name: string }[]; files: { category: string; path: string }[] }
function notifyGraphChanged() {
    window.dispatchEvent(new Event("nexusdesk-graph-data-changed"));
    window.dispatchEvent(new Event("nexusdesk:graph-updated"));
}
export const fsApi = {
    editGraphCategory: async (name: string, newName: string | null): Promise<void> => { await invoke("edit_graph_category", { name, newName }); notifyGraphChanged(); },
    removeGraphFiles: async (entries: { category: string; path: string }[]): Promise<void> => { await invoke("remove_graph_files", { entries }); notifyGraphChanged(); },
    queryGraphIndex: (root: string | null, overlays: Record<string, string>, name?: string): Promise<{ categories: GraphCategory[]; counts: Record<string, number>; reverseTree: import("../features/graph/utils/treeGraph").ReverseTreeNode | null; error: string }> => invoke("query_graph_index", { root, overlays, name: name ?? null }),
    getGraphCategories: (): Promise<GraphCategory[]> => invoke("get_graph_categories"),
    createGraphCategory: async (name: string): Promise<void> => { await invoke("create_graph_category", { name }); notifyGraphChanged(); },
    linkGraphFiles: async (category: string, paths: string[]): Promise<void> => { await invoke("link_graph_files", { category, paths }); notifyGraphChanged(); },
    moveGraphFiles: async (category: string, paths: string[], sources: { category: string; path: string }[]): Promise<void> => {
        await invoke("move_graph_files", { category, paths, sources });
        notifyGraphChanged();
    },
    getGraphSyncData: (): Promise<GraphSyncData> => invoke("get_graph_sync_data"),
    readBinaryFile: (path: string): Promise<number[]> => invoke("read_binary_file", { path }),
    readBinaryFileLimited: (path: string, maxSizeBytes: number): Promise<number[]> => invoke("read_binary_file_limited", { path, maxSizeBytes }),
    writeBinaryFile: (path: string, bytes: number[]): Promise<void> => invoke("write_binary_file", { path, bytes }),
    importAsset: (notePath: string, asset: { sourcePath?: string; name?: string; bytes?: number[] }): Promise<string> => invoke("import_asset", { notePath, ...asset }),
    importFile: (targetDir: string, name: string, bytes: number[]): Promise<string> => invoke("import_asset", { notePath: "", targetDir, name, bytes }),
    localHistory: (path: string): Promise<LocalHistoryEntry[]> => invoke("list_local_history", { path }),
    historyContent: (path: string, id: number): Promise<string> => invoke("local_history_content", { path, id }),
    writeFileClipboard: (paths: string[], cut: boolean): Promise<void> => invoke("write_file_clipboard", { paths, cut }),
    updateFileClipboard: (paths: string[], cut: boolean, sequence: number): Promise<void> => invoke("write_file_clipboard", { paths, cut, expectedSequence: sequence }),
    readFileClipboard: (): Promise<{ sequence: number; paths: string[]; cut: boolean }> => invoke("read_file_clipboard"),
    renameEntry: (sourcePath: string, name: string, opts?: TransferOptions): Promise<string | MoveOutcome> => invoke("rename_entry", { sourcePath, name, opts }),
    deleteEntry: (path: string): Promise<void> => invoke("delete_entry", { path }),
    touchFile: (path: string): Promise<void> => isSnapshot ? Promise.resolve() : invoke("touch_file", { path }),
    recentFiles: (): Promise<string[]> => invoke("recent_files"),
    compareText: (left: string, right: string): Promise<string> => invoke("compare_text", { left, right }),
    isDirectory: (path: string): Promise<boolean> => invoke("is_directory", { path }),
    projectDirectoryExists: (path: string): Promise<boolean> => invoke("project_directory_exists", { path }),
    initProjectDb: (path: string): Promise<void> => invoke("init_project_db", { path }),

    readFile: (path: string): Promise<string> => !isRemotePath(path) && !canReadAsText(path) ? Promise.resolve("") : invoke("read_file", { path }),
    readFileSnapshot: async (path: string, allowMissing = false, encoding?: TextEncoding): Promise<TextSnapshot> =>
        isRemotePath(path) || !canReadAsText(path) ? { content: await fsApi.readFile(path) }
            : invoke("read_file_snapshot", { path, allowMissing, encoding }),
    readEditableFileSnapshot: async (path: string, encoding?: TextEncoding): Promise<TextSnapshot> => {
        try {
            return await fsApi.readFileSnapshot(path, false, encoding);
        } catch (error) {
            if (!String(error).includes("TEXT_ENCODING:")) throw error;
            return { content: "", encodingError: true };
        }
    },
    inspectFileSnapshot: async (path: string, knownVersion?: string, metadataCheck?: { knownStamp?: string }, encoding?: TextEncoding):
        Promise<Partial<TextSnapshot> & { metadataStamp?: string }> =>
        isRemotePath(path) || !canReadAsText(path) ? fsApi.readFileSnapshot(path)
            : invoke("read_file_snapshot", { path, knownVersion, metadataCheck, encoding }),
    textVersion: (content: string): Promise<string> => invoke("text_version", { content }),
    writeFileSnapshot: async (path: string, content: string, expectedVersion: string,
        format?: { sourceEncoding?: TextEncoding; targetEncoding?: TextEncoding }): Promise<TextSaveResult> => {
        const result = await invoke<TextSaveResult>("write_file_snapshot", { path, content, expectedVersion, format });
        invalidateTreeFiles([path]);
        return result;
    },

    readTreeFile: (path: string): Promise<string> => readCachedTreeFile(path, fsApi.readFile),
    invalidateTreeFiles,
    writeFile: async (path: string, content: string): Promise<boolean> => {
        const changed = await invoke<boolean | null>("write_file", { path, content });
        invalidateTreeFiles([path]);
        return changed === true;
    },
    getFileLinks: (path: string, reverse: boolean): Promise<RelatedFileLink[]> => invoke("get_file_links", { path, reverse }),
    parseTreeFileLinks: (path: string, content: string): Promise<TreeFileLinks[]> =>
        isRemotePath(path) ? Promise.resolve([]) : invoke("parse_tree_file_links", { path, content }),

    syncProjectIndex: (path: string, paths?: string[]): Promise<boolean> => invoke("sync_project_index", { path, paths }),

    readDirectory: (path: string, automatic = false): Promise<FileTreeEntry[]> => invoke("read_directory", { path, automatic }),
    readWorkspaceRoot: (path: string): Promise<FileTreeEntry[] | null> =>
        isRemotePath(path) ? fsApi.readDirectory(path) : invoke("read_workspace_root", { path }),

    desktopDirectory: async (): Promise<string> => join(await homeDir(), "Desktop"),
    openFolderDialog: async (defaultPath?: string): Promise<string | null> => {
        const selected = await open({ directory: true, multiple: false, defaultPath });
        return selected as string | null;
    },

    getLogicalTree: (): Promise<FileTreeEntry[]> => invoke("get_logical_tree"),
    getLogicalSyncData: (root: string): Promise<LogicalSyncData> => invoke("get_logical_sync_data", { root }),
    prepareCategorySandbox: (project: string, category: string, partition: "logical" | "graph"): Promise<string> => invoke("prepare_category_sandbox", { project, category, partition }),
    removeLogicalFile: (path: string, category: string): Promise<void> => invoke("remove_logical_file", { path, category }),
    linkLogicalFiles: (category: string, paths: string[]): Promise<void> => invoke("link_logical_files", { category, paths }),
    getHiddenLogicalFiles: (): Promise<[string, string][]> => invoke("get_hidden_logical_files"),

    editLogicalFolder: (name: string, newName: string | null, copy = false, restoreFrontmatterIds?: number[]): Promise<number[]> =>
        invoke("edit_logical_folder", { name, newName, copy, restoreFrontmatterIds }),

    createLogicalFolder: (name: string): Promise<void> => invoke("create_logical_folder", { name }),

    setLogicalReferences: async (paths: string[], category: string, graphSources: { category: string; path: string }[]): Promise<void> => {
        await invoke("set_logical_references", { paths, category, graphSources });
        if (graphSources.length) notifyGraphChanged();
    },

    copyFileToDir: (sourcePath: string, targetDir: string, opts?: TransferOptions): Promise<void> =>
        invoke("copy_file_to_dir", { sourcePath, targetDir, opts }),

    moveEntry: (sourcePath: string, targetDir: string, opts?: TransferOptions): Promise<string | MoveOutcome> => invoke("move_entry", { sourcePath, targetDir, opts }),

    createPhysicalFile: (path: string): Promise<void> => invoke("create_physical_file", { path }),

    createPhysicalDir: (path: string): Promise<void> => invoke("create_physical_dir", { path }),
};

export interface GitFileStatus { path: string; worktreePath: string; staged: boolean; unstaged: boolean; conflict: boolean; status: string }
export interface GitStagedStats { additions: number; deletions: number; binary: number }
export interface GitLogEntry { id: string; parents: string[]; message: string; author: string; time: number; refs: string[]; pushed: boolean; recoveryPatch: boolean; isHead: boolean }
export interface GitRevisionChange { path: string; status: string }
export interface GitSettings { remote: string; token: string }
export interface CodexApiProfile { id: string; name: string; model: string; models?: string[]; proxyUrl: string; apiKey?: string | null; apiKeyConfigured?: boolean; apiKeySourceIds?: string[] }
export interface CodexRouting { profiles: CodexApiProfile[]; activeProfileId: string; timeoutFallback: boolean; timeoutSeconds: number; pingRetryEnabled: boolean; pingRetryLimit: number; idleRetryEnabled: boolean; idleRetrySeconds: number; errorFallback: boolean; errorLimit: number; useWebscoutSearch: boolean; imagegenTrust: boolean }
export type CodexNewlineShortcut = "shift-enter" | "alt-enter";
export interface CodexSettings extends CodexRouting { wireApi: string; model: string; proxyUrl: string; apiKeyConfigured: boolean; imagegenProxyUrl: string; imagegenApiKeyConfigured: boolean; trustMode: boolean; showTooltips: boolean; newlineShortcut: CodexNewlineShortcut | null; checkForUpdateOnStartup: boolean }
export type GitProvider = "github" | "gitlab" | "gitee";
export interface GitRepository { name: string; fullName: string; cloneUrl: string; private: boolean }
export interface GitCloneAuth { token: string; provider: GitProvider }
export type TreeFileStatus = "clean" | "ignored" | "modified" | "added" | "untracked" | "conflict" | "deleted";
export interface GitTreeStatus { path: string; status: TreeFileStatus }
interface GitStatusSnapshot { files: GitFileStatus[]; tree: GitTreeStatus[] }
const gitStatusRequests = new Map<string, { revision: number; request?: Promise<GitStatusSnapshot> }>();
function invalidateGitStatus(repoPath: string) {
    const entry = gitStatusRequests.get(repoPath);
    if (entry) entry.revision++;
}
function gitStatusSnapshot(repoPath: string): Promise<GitStatusSnapshot> {
    let entry = gitStatusRequests.get(repoPath);
    if (!entry) {
        entry = { revision: 0 };
        gitStatusRequests.set(repoPath, entry);
    }
    if (entry.request) return entry.request;
    const current = entry;
    current.request = (async () => {
        // 合并同一批事件中来自文件树与 Git 面板的请求。
        await new Promise(resolve => setTimeout(resolve, 40));
        while (true) {
            const revision = current.revision;
            const result = await invoke<GitStatusSnapshot>("get_git_status_snapshot", { repoPath });
            if (revision === current.revision) return result;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    })().finally(() => { gitStatusRequests.delete(repoPath); });
    return current.request;
}
async function mutateGit<T>(command: string, args: Record<string, unknown>): Promise<T> {
    const repoPath = args.repoPath as string;
    invalidateGitStatus(repoPath);
    try {
        const result = await invoke<T>(command, args);
        window.dispatchEvent(new CustomEvent("git-comparison-refresh", { detail: repoPath }));
        return result;
    }
    finally { invalidateGitStatus(repoPath); }
}

export type { DiffModel } from "../features/git/utils/gitDiff";
export type GitDiffMode = "local" | "staged" | "unstaged";
type GitRevertRedo = { head: unknown; targets: unknown[] };
export interface GitComparisonSnapshot extends TextSnapshot { left: string; indexVersion?: string; path: string }
export const gitApi = {
    analyzePatch: (patch: string) => invoke<DiffModel>("analyze_git_patch", { patch }).then(addInlineDiff),
    compareText: (left: string, right: string) => invoke<DiffModel>("compare_text_model", { left, right }).then(addInlineDiff),
    comparisonSnapshot: (repoPath: string, path: string, mode: GitDiffMode): Promise<GitComparisonSnapshot> => invoke("get_git_comparison_snapshot", { repoPath, path, mode }),
    findTextDiff: (repoPath: string, paths: string[], mode: GitDiffMode, commitId?: string): Promise<[string, string] | null> => invoke("find_git_text_diff", { repoPath, paths, mode, commitId }),
    saveWorktreeAndIndex: (repoPath: string, path: string, content: string, expectedVersion: string, expectedIndex: string): Promise<{ version: string; indexVersion: string; logicalChanged: boolean }> => mutateGit("save_git_worktree_and_index", { repoPath, path, content, expectedVersion, expectedIndex }),
    invalidateStatus: invalidateGitStatus,
    pathHistory: (path: string, limit = 100): Promise<{ root: string; entries: { commit: GitLogEntry; changes: GitRevisionChange[] }[] }> => invoke("get_git_path_history", { path, limit }),
    openSnapshot: (repoPath: string, commitId: string): Promise<void> => invoke("open_git_snapshot", { repoPath, commitId }),
    worktreeFilePath: (repoPath: string, path: string): Promise<string> => invoke("get_git_worktree_file_path", { repoPath, path }),
    isInstalled: (): Promise<boolean> => invoke("is_git_installed"),
    settings: (repoPath: string): Promise<GitSettings> => invoke("get_git_settings", { repoPath }),
    saveSettings: (repoPath: string, settings: GitSettings): Promise<void> => invoke("save_git_settings", { repoPath, settings }),
    listRepositories: (provider: GitProvider, token: string): Promise<GitRepository[]> => invoke("list_git_repositories", { provider, token }),
    cloneRepository: (requestId: string, url: string, targetPath: string, auth?: GitCloneAuth): Promise<void> => invoke("clone_git_repository", { requestId, url, targetPath, token: auth?.token, provider: auth?.provider }),
    cancelClone: (requestId: string): Promise<boolean> => invoke("cancel_git_clone", { requestId }),
    push: (repoPath: string): Promise<void> => mutateGit("push_git_repository", { repoPath }),
    pull: (repoPath: string): Promise<number> => mutateGit("pull_git_repository", { repoPath }),
    fetch: (repoPath: string): Promise<void> => mutateGit("fetch_git_repository", { repoPath }),
    behindCount: (repoPath: string): Promise<number> => invoke("get_git_behind_count", { repoPath }),
    resolveConflict: (repoPath: string, path: string): Promise<void> => mutateGit("resolve_git_conflict", { repoPath, path }),
    conflictVersions: (repoPath: string, path: string): Promise<[string, string, string]> => invoke("get_git_conflict_versions", { repoPath, path }),
    finishMerge: (repoPath: string, message: string): Promise<string> => mutateGit("finish_git_merge", { repoPath, message }),
    abortMerge: (repoPath: string): Promise<void> => mutateGit("abort_git_merge", { repoPath }),
    undoCommit: (repoPath: string, commitId: string): Promise<void> => mutateGit("undo_git_commit", { repoPath, commitId }),
    undoPushedCommit: (repoPath: string, commitId: string): Promise<void> => mutateGit("undo_pushed_git_commit", { repoPath, commitId }),
    restorePushedCommit: (repoPath: string, baseId: string): Promise<void> => mutateGit("restore_pushed_git_commit", { repoPath, baseId }),
    initRepository: (repoPath: string): Promise<void> => mutateGit("init_git_repository", { repoPath }),
    isRepository: (repoPath: string): Promise<boolean> => invoke("is_git_repository", { repoPath }),
    directory: (repoPath: string): Promise<string> => invoke("get_git_directory", { repoPath }),
    treeStatus: (repoPath: string): Promise<GitTreeStatus[]> => gitStatusSnapshot(repoPath).then(snapshot => snapshot.tree),
    revert: (repoPath: string, path: string): Promise<string> => mutateGit("revert_git_file", { repoPath, path }),
    revertMany: (repoPath: string, paths: string[]): Promise<string> => mutateGit("revert_git_files", { repoPath, paths }),
    undoRevert: (repoPath: string): Promise<string[]> => mutateGit("undo_git_revert", { repoPath }),
    undoRevertRecord: (repoPath: string, recordId: string): Promise<GitRevertRedo> => mutateGit("undo_git_revert_record", { repoPath, recordId }),
    redoRevert: (repoPath: string, redo: GitRevertRedo): Promise<string> => mutateGit("redo_git_revert", { repoPath, redo }),
    ignore: (repoPath: string, path: string): Promise<void> => mutateGit("ignore_git_file", { repoPath, path }),
    revisionChanges: (repoPath: string, commitId: string): Promise<GitRevisionChange[]> => invoke("get_git_revision_changes", { repoPath, commitId }),
    revisionDiff: (repoPath: string, commitId: string, path: string): Promise<string> => invoke("get_git_revision_diff", { repoPath, commitId, path }),
    revisionText: (repoPath: string, commitId: string, path: string, encoding?: TextEncoding): Promise<string> => invoke("get_git_revision_text", { repoPath, commitId, path, encoding }),
    revisionFiles: (repoPath: string, commitId: string): Promise<{ path: string }[]> => invoke("get_git_revision_files", { repoPath, commitId }),
    status: (repoPath: string): Promise<GitFileStatus[]> => gitStatusSnapshot(repoPath).then(snapshot => snapshot.files),
    stagedStats: (repoPath: string): Promise<GitStagedStats> => invoke("get_git_staged_stats", { repoPath }),
    stage: (repoPath: string, path: string, staged: boolean): Promise<void> => mutateGit("stage_git_file", { repoPath, path, staged }),
    stageMany: (repoPath: string, paths: string[], staged: boolean, unstagePaths?: string[]): Promise<void> => mutateGit("stage_git_files", { repoPath, paths, staged, unstagePaths }),
    commit: (repoPath: string, message: string): Promise<string> => mutateGit("commit_git", { repoPath, message }),
    log: (repoPath: string, limit = 100): Promise<GitLogEntry[]> => invoke("get_git_log", { repoPath, limit }),
    diff: (repoPath: string, path: string, mode: GitDiffMode): Promise<string> => invoke("get_git_diff", { repoPath, path, mode }),
};

export const codexSettingsApi = {
    read: (): Promise<CodexSettings> => invoke("codex_settings_read"),
    save: async (input: CodexRouting & { model: string; proxyUrl: string; apiKey?: string; imagegenProxyUrl?: string; imagegenApiKey?: string; trustMode: boolean; showTooltips: boolean; newlineShortcut: CodexNewlineShortcut | null; checkForUpdateOnStartup: boolean }): Promise<void> => {
        await invoke("codex_settings_save", { input });
        window.dispatchEvent(new Event("codex-settings-saved"));
    },
};
export const chatApi = {
    readSettings: (): Promise<ChatSettings> => invoke("chat_settings_read"),
    saveSettings: (input: ChatSettings): Promise<void> => invoke("chat_settings_save", { input }),
    prepare: (requestId: string): Promise<void> => invoke("prepare_chat", { requestId }),
    cancel: (requestId: string): Promise<void> => invoke("cancel_chat", { requestId }),
    copyImage: (image: ChatImage): Promise<void> => invoke("copy_chat_image", { image }),
    images: (prompt: string, images: ChatImage[], overrides: ChatOverrides & { count: number; quality?: string }, size: string): Promise<ChatImage[]> => invoke("chat_images", { prompt, images, overrides, size }),
    complete: (requestId: string, messages: { role: "user" | "assistant"; content: string; imageUrls?: string[] }[], overrides?: ChatOverrides): Promise<void> => invoke("chat_completion", { requestId, messages, overrides }),
};

export interface ChatOverrides {
    profileId: string;
    model?: string;
}

export interface ChatProfile {
    id: string;
    name: string;
    api: string;
    key?: string;
    keyConfigured?: boolean;
    model: string;
    format: string;
    imageModel?: string | null;
    imageSize?: string | null;
    customSize?: string | null;
    count?: number | null;
    quality?: string | null;
}

export interface ChatProfileGroup {
    activeId: string;
    profiles: ChatProfile[];
}

export interface ChatSettings {
    text: ChatProfileGroup;
    image: ChatProfileGroup;
    imageDefaults: ChatProfile;
}

export interface ChatImage {
    name: string;
    url: string;
    summary?: string;
}

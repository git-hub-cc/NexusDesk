import { storedNumber, useProjectUIState } from "@/hooks/usePersistentState";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import { ArrowUpToLine, createLucideIcon, Copy, GitCommit, RefreshCw, RotateCcw, Undo2, Upload, Download } from "lucide-react";
import { gitApi, fsApi, type GitStagedStats, type GitFileStatus, type GitLogEntry, type GitRevisionChange } from "@/utils/api";
import { useWorkspaceStore, flushPendingWrites } from "@/stores/workspaceStore";
import { GitFileTree, type GitTreeTarget } from "./GitFileTree";
import { isBinaryAsset, isImage } from "@/utils/assets";
import { confirmAction } from "@/utils/dialogs";
import { isRemotePath } from "@/features/workspace/utils/remote";
import { codexCommitMessagePath, commitDraftEvent, getCommitDraft, rememberCommitDraft, receiveCommitDraft } from "@/features/codex/utils/codexCommitMessage";
import { setSpeechTarget } from "@/features/speech/utils/speechTarget";
import { OperationProgress } from "@/components/OperationProgress";
import { fileOperationHistory } from "@/features/files/utils/fileOperationHistory";
import { samePath } from "@/utils/paths";

const CloudSync = createLucideIcon("CloudSync", [
    ["path", { d: "M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284", key: "cloud" }],
    ["path", { d: "M8 14h8l-2-2m2 2-2 2", key: "right-arrow" }],
    ["path", { d: "M16 20H8l2-2m-2 2 2 2", key: "left-arrow" }],
]);

const LINE_STATS_FILE_LIMIT = 1000;

export function GitPanel({ active = true }: { active?: boolean }) {
    const root = useWorkspaceStore(s => s.rootPath);
    if (isRemotePath(root)) return <p className="p-3 text-ui-title text-ide-text-secondary">远程 Git 操作请在终端中执行。</p>;
    return root ? <RepositoryPanel key={root} active={active} root={root} /> : <p className="p-3 text-ui-title text-ide-text-secondary">请先打开 Git 项目文件夹。</p>;
}

function RepositoryPanel({ root, active }: { root: string; active: boolean }) {
    const panelRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const focusCommitMessageOnReturn = useRef(false);
    const [contextMenuTargets, setContextMenuTargets] = useState<GitTreeTarget[] | null>(null);
    const [files, setFiles] = useState<GitFileStatus[]>([]);
    const [log, setLog] = useState<GitLogEntry[]>([]);
    const [historyQuery, setHistoryQuery] = useState("");
    const historyListRef = useRef<HTMLDivElement>(null);
    const [historyScrolled, setHistoryScrolled] = useState(false);
    const normalizedHistoryQuery = historyQuery.trim().toLowerCase();
    const filteredLog = log.filter(commit => commit.message.toLowerCase().includes(normalizedHistoryQuery));
    function scrollHistoryToTop() {
        if (historyListRef.current) historyListRef.current.scrollTop = 0;
    }
    const [hasRemote, setHasRemote] = useState(false);
    const [behindCount, setBehindCount] = useState(0);
    const [mergeInProgress, setMergeInProgress] = useState(false);
    const [message, updateMessage] = useState(() => getCommitDraft(root) ?? "");
    const setMessage = useCallback((value: string) => {
        rememberCommitDraft(root, value);
        updateMessage(value);
    }, [root]);
    const messageHistory = useRef<{ entries: string[]; index: number; draft: string } | null>(null);
    const changeMessage = useCallback((value: string) => {
        messageHistory.current = null;
        setMessage(value);
    }, [setMessage]);
    useEffect(() => {
        const receive = (event: Event) => {
            const detail = (event as CustomEvent<{ root: string; message: string }>).detail;
            if (detail.root === root) { messageHistory.current = null; updateMessage(detail.message); }
        };
        window.addEventListener(commitDraftEvent, receive);
        return () => window.removeEventListener(commitDraftEvent, receive);
    }, [root, changeMessage]);
    function appendCommitMessage(commitMessage: string) {
        changeMessage(message.trim() ? `${message.trimEnd()}\n\n${commitMessage}` : commitMessage);
    }
    function navigateMessageHistory(event: React.KeyboardEvent<HTMLTextAreaElement>) {
        if (event.currentTarget.readOnly || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        const input = event.currentTarget;
        if (input.selectionStart !== input.selectionEnd) return;
        const older = event.key === "ArrowUp";
        if (older ? message.slice(0, input.selectionStart).includes("\n") : message.slice(input.selectionEnd).includes("\n")) return;
        let history = messageHistory.current;
        if (!history) {
            if (!older) return;
            history = { entries: [...new Set(log.map(commit => commit.message).filter(value => value.trim()))], index: -1, draft: message };
            messageHistory.current = history;
        }
        if (!history.entries.length) return;
        event.preventDefault();
        event.stopPropagation();
        history.index = Math.max(-1, Math.min(history.entries.length - 1, history.index + (older ? 1 : -1)));
        const value = history.index < 0 ? history.draft : history.entries[history.index];
        setMessage(value);
        requestAnimationFrame(() => {
            if (!input.isConnected) return;
            const position = older ? 0 : value.length;
            input.setSelectionRange(position, position);
        });
    }
    const [error, setError] = useState("");
    const [isRepository, setIsRepository] = useState<boolean | null>(null);
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const [operation, setOperation] = useState("");
    const [stage, setStage] = useState("");
    const [pending, setPending] = useState(new Map<string, boolean>());
    const [writing, setWriting] = useState(new Set<string>());
    const batch = useRef<Map<string, boolean> | null>(null);
    const [statusUpdatedAt, setStatusUpdatedAt] = useState<Date | null>(null);
    const pendingRef = useRef(new Map<string, boolean>());
    const queue = useRef(Promise.resolve());
    const historyLimit = useRef(100);
    const historyRequest = useRef(0);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [historyError, setHistoryError] = useState("");
    const deferredRefresh = useRef<"full" | "status" | null>("full");
    const statsQueue = useRef(Promise.resolve());
    const [stats, setStats] = useState<{ snapshot: Date | null; totals?: GitStagedStats }>();
    const [fileWidth, setFileWidth] = useProjectUIState(root, "git.fileWidth", value => storedNumber(value, 44, 20, 70));
    const [messageWidth, setMessageWidth] = useProjectUIState(root, "git.messageWidth", value => storedNumber(value, 24, 16, 45));
    const [resizing, setResizing] = useState(false);
    const columnsRef = useRef<HTMLDivElement>(null);
    const [revision, setRevision] = useState<GitLogEntry | null>(null);
    const [revisionFiles, setRevisionFiles] = useState<GitRevisionChange[]>([]);
    const [loadingRevision, setLoadingRevision] = useState(false);
    const revisionRequest = useRef(0);
    const statusRequest = useRef(0);
    const mounted = useRef(true);
    const locked = useRef(false);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

    function focusCommitMessageEnd() {
        const textarea = textareaRef.current;
        if (!textarea) return;
        const end = textarea.value.length;
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(end, end);
        textarea.scrollTop = textarea.scrollHeight;
    }

    useLayoutEffect(() => {
        if (revision || !focusCommitMessageOnReturn.current) return;
        focusCommitMessageOnReturn.current = false;
        focusCommitMessageEnd();
    }, [revision]);

    useEffect(() => {
        let alive = true;
        codexCommitMessagePath(root).then(path => fsApi.readFile(path)).then(content => {
            if (alive) receiveCommitDraft(root, getCommitDraft(root) ?? content);
        }).catch(() => {});
        return () => { alive = false; };
    }, [root]);

    const refreshStatus = useCallback(async () => {
        const request = ++statusRequest.current;
        const startedAt = performance.now();
        console.info(`[git] status refresh start request=${request} root=${root}`);
        try {
        const [status] = await Promise.all([
            gitApi.status(root),
            useWorkspaceStore.getState().rootPath === root
                ? useWorkspaceStore.getState().refreshTreeStatuses() : Promise.resolve(),
        ]);
        if (mounted.current && request === statusRequest.current) {
            setFiles(previous => {
                return previous.length === status.length && status.every((file, i) => {
                    const old = previous[i];
                    return old.path === file.path && old.worktreePath === file.worktreePath &&
                        old.staged === file.staged && old.unstaged === file.unstaged &&
                        old.conflict === file.conflict && old.status === file.status;
                }) ? previous : status;
            });
            setStatusUpdatedAt(new Date());
        }
        console.info(`[git] status refresh complete request=${request} elapsed_ms=${(performance.now() - startedAt).toFixed(1)} files=${status.length}`);
        } catch (error) {
            console.error(`[git] status refresh failed request=${request} elapsed_ms=${(performance.now() - startedAt).toFixed(1)}`, error);
            throw error;
        }
    }, [root]);
    const refreshHistory = useCallback(async (limit = historyLimit.current) => {
        const request = ++historyRequest.current;
        setHistoryLoading(true);
        setHistoryError("");
        try {
            const history = await gitApi.log(root, limit);
            if (mounted.current && request === historyRequest.current) {
                historyLimit.current = limit;
                setLog(history);
            }
        } catch (error) {
            if (mounted.current && request === historyRequest.current) setHistoryError(String(error));
        } finally {
            if (mounted.current && request === historyRequest.current) setHistoryLoading(false);
        }
    }, [root]);

    const refresh = useCallback(async () => {
        const exists = await gitApi.isRepository(root);
        if (!mounted.current) return;
        setIsRepository(exists);
        if (!exists) {
            historyRequest.current++;
            statusRequest.current++;
            setHistoryLoading(false);
            setHistoryError("");
            setFiles([]);
            setLog([]);
            setHistoryScrolled(false);
            setHasRemote(false);
            setError("");
            return;
        }
        const status = refreshStatus();
        void refreshHistory();
        const [, settings] = await Promise.all([status, gitApi.settings(root)]);
        const behind = settings.remote.trim() ? await gitApi.behindCount(root) : 0;
        if (mounted.current) {
            setHasRemote(!!settings.remote.trim());
            setBehindCount(behind);
            setError("");
        }
    }, [root, refreshHistory, refreshStatus]);
    useEffect(() => {
        const report = (error: unknown) => { if (mounted.current) setError(String(error)); };
        if (active && deferredRefresh.current) {
            const action = deferredRefresh.current === "full" ? refresh : refreshStatus;
            deferredRefresh.current = null;
            void action().catch(report);
        }
        const onFocus = () => {
            if (!active) deferredRefresh.current = "full";
            else if (!locked.current && !pendingRef.current.size) void refresh().catch(report);
        };
        window.addEventListener("focus", onFocus);
        window.addEventListener("git-settings-changed", onFocus);
        return () => {
            window.removeEventListener("focus", onFocus);
            window.removeEventListener("git-settings-changed", onFocus);
        };
    }, [active, refresh, refreshStatus]);

    useEffect(() => {
        if (!isRepository) return;
        const onRefresh = () => {
            if (!active) {
                deferredRefresh.current ??= "status";
                return;
            }
            if (locked.current || pendingRef.current.size) return;
            void refreshStatus().catch(e => { if (mounted.current) setError(String(e)); });
        };
        window.addEventListener("workspace-status-refresh", onRefresh);
        return () => window.removeEventListener("workspace-status-refresh", onRefresh);
    }, [active, isRepository, refreshStatus]);

    async function run(action: () => Promise<void>, mutate = false, label = "正在执行 Git 操作") {
        if (locked.current || pendingRef.current.size) return;
        locked.current = true; setBusy(true); setError(""); setNotice("");
        setOperation(label);
        setStage(mutate ? "正在保存文件" : label);
        try {
            if (mutate) await flushPendingWrites();
            if (mounted.current) setStage(label);
            await action();
            if (mutate && mounted.current) {
                setStage("正在刷新 Git 状态");
                await refresh();
            }
        } catch (e) { if (mounted.current) setError(String(e)); }
        finally { locked.current = false; if (mounted.current) setBusy(false); }
    }
    async function initializeRepository() {
        await run(async () => {
            await gitApi.initRepository(root);
            if (!mounted.current) return;
            setIsRepository(true);
            setNotice("Git 仓库初始化成功");
            setStage("正在刷新 Git 状态");
            await refresh();
        }, false, "正在初始化仓库");
    }
    const stageMany = useCallback((candidates: GitFileStatus[], staged: boolean) => {
        if (locked.current) return;
        const changes = batch.current ?? new Map<string, boolean>();
        for (const file of candidates) {
            if (file.conflict || (pendingRef.current.has(file.path) && !changes.has(file.path))) continue;
            if (file.staged === staged) {
                changes.delete(file.path);
                pendingRef.current.delete(file.path);
            } else {
                changes.set(file.path, staged);
                pendingRef.current.set(file.path, staged);
            }
        }
        setPending(new Map(pendingRef.current));
        if (batch.current || !changes.size) return;
        batch.current = changes;
        setError("");
        // 在写入开始前合并同一路径的最终意图，已开始的批次按顺序完成。
        const ready = new Promise<void>(resolve => setTimeout(resolve, 150));
        queue.current = queue.current.then(async () => {
            await ready;
            batch.current = null;
            if (!mounted.current || !changes.size) return;
            const add: string[] = [];
            const remove: string[] = [];
            changes.forEach((checked, path) => (checked ? add : remove).push(path));
            setWriting(new Set(changes.keys()));
            try {
                await flushPendingWrites();
                if (add.length) await gitApi.stageMany(root, add, true, remove);
                else await gitApi.stageMany(root, remove, false);
            }
            catch (e) { if (mounted.current) setError(String(e)); }
            finally {
                try { if (mounted.current) await refreshStatus(); } catch (e) { if (mounted.current) setError(String(e)); }
                for (const path of changes.keys()) pendingRef.current.delete(path);
                if (mounted.current) {
                    setWriting(new Set());
                    setPending(new Map(pendingRef.current));
                }
            }
        });
    }, [refreshStatus, root]);
    const selection = useMemo(() => ({
        checked: (file: GitFileStatus) => pending.get(file.path) ?? file.staged,
        eligible: (file: GitFileStatus) => !file.conflict,
        pending: (file: GitFileStatus) => writing.has(file.path),
        disabled: busy,
        onChange: stageMany,
    }), [busy, pending, stageMany, writing]);
    async function openDiff(file: GitFileStatus, staged = false) {
        await flushPendingWrites();
        const content = isBinaryAsset(file.path) ? "" : await gitApi.diff(root, file.path, staged ? "staged" : "local");
        if (!mounted.current) return;
        useWorkspaceStore.getState().openTab({ id: `git-diff:${root}:${file.path}:${staged ? "staged" : "local"}`, path: isImage(file.path) ? file.path : file.worktreePath, diffContext: { root, path: file.path }, diffReadOnly: file.status === "删除" || (staged && file.unstaged), title: `${file.path.split("/").pop()} (${staged ? "已暂存" : "本地更改"})`, diff: content, diffStaged: staged, imageDiff: isImage(file.path) ? { repoPath: root, staged } : undefined });
    }
    async function openMergeEditor(file: GitFileStatus) {
        try {
            const [ours, theirs, base] = await gitApi.conflictVersions(root, file.path);
            const path = await gitApi.worktreeFilePath(root, file.path);
            const result = await fsApi.readFile(path);
            useWorkspaceStore.getState().openTab({ id: `git-merge:${root}:${file.path}`, path: file.path, title: `合并 · ${file.path.split("/").pop()}`, diff: "", mergeConflict: { root, ours, theirs, base }, content: result });
        } catch (e) { setError(String(e)); }
    }
    async function selectRevision(commit: GitLogEntry) {
        const request = ++revisionRequest.current;
        setRevision(commit); setLoadingRevision(true); setError("");
        try {
            const entries = await gitApi.revisionChanges(root, commit.id);
            if (mounted.current && request === revisionRequest.current) setRevisionFiles(entries);
        } catch (e) { if (mounted.current && request === revisionRequest.current) { setRevisionFiles([]); setError(String(e)); } }
        finally { if (mounted.current && request === revisionRequest.current) setLoadingRevision(false); }
    }
    function returnToLocal() {
        revisionRequest.current++; setRevision(null); setLoadingRevision(false);
        useWorkspaceStore.getState().returnFromRevision(root);
    }
    async function copyCommitMessage(commit: GitLogEntry) {
        try {
            await navigator.clipboard.writeText(commit.message);
            if (mounted.current) setNotice("已复制提交说明");
        } catch (e) { if (mounted.current) setError(String(e)); }
    }
    async function undoCommit(commit: GitLogEntry) {
        if (!commit.isHead || commit.pushed) return;
        const confirmed = await confirmAction(
            `撤销提交 ${commit.id.slice(0, 8)}「${commit.message.split("\n")[0]}」？提交会从当前分支移除，文件更改会保留在暂存区。`,
            { title: "撤销本地提交", confirmLabel: "撤销提交", cancelLabel: "取消" }
        );
        if (!confirmed) return;
        await run(async () => {
            await gitApi.undoCommit(root, commit.id);
            if (!mounted.current) return;
            appendCommitMessage(commit.message);
            if (revision) returnToLocal();
            setNotice(`已撤销提交 ${commit.id.slice(0, 8)}，更改已保留在暂存区`);
        }, true, "正在撤销提交");
    }
    async function undoPushedCommit(commit: GitLogEntry) {
        if (!commit.isHead || !commit.pushed || !hasRemote) return;
        const confirmed = await confirmAction(
            `撤销已推送的提交 ${commit.id.slice(0, 8)}「${commit.message.split("\n")[0]}」？操作会临时生成 patch-${commit.parents[0]?.slice(0, 8)}.md，将当前分支重置到父提交并强制更新远程分支，然后自动恢复更改到工作区（未暂存）；成功后会删除补丁文件。`,
            { title: "撤销并推送", confirmLabel: "撤销并推送", cancelLabel: "取消" }
        );
        if (!confirmed) return;
        const riskConfirmed = await confirmAction(
            "最后确认：继续会重写远程分支历史并删除该提交。其他人可能已基于该提交继续工作；若远端在验证后再次变化，推送仍可能被拒绝。请确认团队已协调并接受此风险。",
            { title: "确认强制更新远程", confirmLabel: "确认撤销并强推", cancelLabel: "取消", defaultAction: "cancel" }
        );
        if (!riskConfirmed) return;
        await run(async () => {
            await gitApi.undoPushedCommit(root, commit.id);
            if (!mounted.current) return;
            appendCommitMessage(commit.message);
            if (revision) returnToLocal();
            setNotice("已撤销并推送，原提交更改已恢复到工作区（未暂存），补丁文件已清理");
        }, true, "正在撤销并推送");
    }
    async function restorePushedCommit(commit: GitLogEntry) {
        if (!commit.isHead || !commit.recoveryPatch) return;
        const confirmed = await confirmAction(
            `将 patch-${commit.id.slice(0, 8)}.md 中的更改恢复为新提交并推送到远程？`,
            { title: "恢复撤销内容", confirmLabel: "恢复并推送", cancelLabel: "取消" }
        );
        if (!confirmed) return;
        await run(async () => {
            await gitApi.restorePushedCommit(root, commit.id);
            if (revision) returnToLocal();
            setNotice("已恢复撤销内容并推送到远程");
        }, true, "正在恢复并推送");
    }
    async function openRevisionFile(path: string) {
        if (!revision) return;
        const commit = revision;
        const request = revisionRequest.current;
        const content = isBinaryAsset(path) ? "" : await gitApi.revisionDiff(root, commit.id, path);
        if (!mounted.current || request !== revisionRequest.current) return;
        useWorkspaceStore.getState().openTab({ id: `git-revision:${root}:${commit.id}:${path}`, path, diffContext: { root, path }, title: `${path.split("/").pop()} @${commit.id.slice(0, 8)}`, diff: content, revision: commit.id, imageDiff: isImage(path) ? { repoPath: root, staged: false, commitId: commit.id } : undefined, diffLabels: [commit.parents[0] ? `父提交 ${commit.parents[0].slice(0, 8)}` : "空版本 · 首次提交前", `当前提交 ${commit.id.slice(0, 8)}`] });
    }
    async function fileAction(selected: GitTreeTarget[], action: "revert" | "ignore") {
        const directories = new Set(selected.filter(target => target.directory).map(target => target.path));
        const selectedFiles = new Set(selected.filter(target => !target.directory).map(target => target.path));
        const hasSelectedParent = (path: string) => {
            for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
                if (directories.has(path.slice(0, i))) return true;
            }
            return false;
        };
        const matchesSelection = (path: string) => selectedFiles.has(path) || hasSelectedParent(path);
        const roots = selected.filter(target => !hasSelectedParent(target.path));
        await run(async () => {
            await flushPendingWrites();
            const targets = files.filter(file => matchesSelection(file.path));
            try {
                if (action === "ignore") { for (const target of roots) await gitApi.ignore(root, target.path + (target.directory ? "/*" : "")); }
                else {
                    const paths = targets.map(file => file.path);
                    if (!paths.length) return;
                    let recordId = await gitApi.revertMany(root, paths);
                    let redo: Awaited<ReturnType<typeof gitApi.undoRevertRecord>> | undefined;
                    const currentRoot = useWorkspaceStore.getState().rootPath;
                    if (!currentRoot || !samePath(currentRoot, root)) return;
                    fileOperationHistory.selectProject(root);
                    fileOperationHistory.record({
                        undo: async () => {
                            await flushPendingWrites();
                            redo = await gitApi.undoRevertRecord(root, recordId);
                            window.dispatchEvent(new Event("workspace-status-refresh"));
                            window.dispatchEvent(new Event("nexusdesk:files-moved"));
                        },
                        redo: async () => {
                            if (!redo) throw new Error("找不到可重做的 Git 回退");
                            await flushPendingWrites();
                            recordId = await gitApi.redoRevert(root, redo);
                            window.dispatchEvent(new Event("workspace-status-refresh"));
                            window.dispatchEvent(new Event("nexusdesk:files-moved"));
                        },
                    });
                }
            } finally {
                // 关闭受影响的编辑器和差异视图，避免旧内容覆盖磁盘结果。
                const state = useWorkspaceStore.getState();
                const prefix = root.replace(/\\/g, "/") + "/";
                for (const pane of ["left", "right"] as const) {
                    for (const tab of pane === "left" ? state.leftTabs : state.rightTabs) {
                        const path = tab.path.replace(/\\/g, "/");
                        const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path;
                        if (!tab.revision && (action === "revert" ? matchesSelection(relative) : relative === ".gitignore")) state.closeTab(tab.id, pane);
                    }
                }
                if (mounted.current) setStage("正在刷新 Git 状态");
                await refresh();
                panelRef.current?.focus();
            }
            if (mounted.current && action === "ignore") setNotice(`已加入 .gitignore：${roots.map(target => target.path).join("、")}（已跟踪文件仍由 Git 跟踪）`);
        }, false, action === "ignore" ? "正在更新忽略规则" : "正在回退文件");
    }
    async function replayFileOperation(redo = false) {
        fileOperationHistory.selectProject(root);
        if (redo || fileOperationHistory.canUndo) {
            await run(async () => {
                await fileOperationHistory.replay(redo);
                window.dispatchEvent(new Event("workspace-status-refresh"));
                window.dispatchEvent(new Event("nexusdesk:files-moved"));
            }, true, redo ? "正在重做最近操作" : "正在撤销最近操作");
            return;
        }
        await run(async () => {
            const paths = await gitApi.undoRevert(root);
            if (!paths.length) { setNotice("没有可撤销的文件回退"); return; }
            const state = useWorkspaceStore.getState();
            for (const pane of ["left", "right"] as const) {
                for (const tab of pane === "left" ? state.leftTabs : state.rightTabs) {
                    const path = tab.path.replace(/\\/g, "/");
                    const relative = path.startsWith(`${root.replace(/\\/g, "/")}/`) ? path.slice(root.length + 1) : path;
                    if (!tab.revision && paths.includes(relative)) state.closeTab(tab.id, pane);
                }
            }
            setNotice(`已撤销回退，恢复 ${paths.length} 个文件`);
        }, true, "正在撤销文件回退");
    }
    const operationsPending = busy || pending.size > 0;
    const skipLineStats = files.length > LINE_STATS_FILE_LIMIT;
    const selectedCount = useMemo(() => files.reduce((count, file) => count + Number(selection.checked(file)), 0), [files, selection]);
    const conflictCount = useMemo(() => files.reduce((count, file) => count + Number(file.conflict), 0), [files]);
    const selectedStats = selectedCount === 0 ? { additions: 0, deletions: 0, binary: 0 }
        : stats?.snapshot === statusUpdatedAt ? stats.totals : undefined;
    useEffect(() => {
        if (skipLineStats || !selectedCount || pending.size || stats?.snapshot === statusUpdatedAt) return;
        let cancelled = false;
        // 同时只运行一次统计，跳过排队期间已过期的快照。
        statsQueue.current = statsQueue.current.then(async () => {
            if (cancelled) return;
            try {
                const totals = await gitApi.stagedStats(root);
                if (!cancelled) setStats({ snapshot: statusUpdatedAt, totals });
            } catch (error) {
                console.error("[git] staged stats failed", error);
                if (!cancelled) setStats({ snapshot: statusUpdatedAt });
            }
        });
        return () => { cancelled = true; };
    }, [pending.size, root, selectedCount, skipLineStats, stats, statusUpdatedAt]);
    const resizeColumns = (index: 0 | 1, clientX: number) => {
        const bounds = columnsRef.current?.getBoundingClientRect();
        if (!bounds || bounds.width <= 4) return;
        const usableWidth = bounds.width - 4;
        const position = Math.max(0, Math.min(100, (clientX - bounds.left) / usableWidth * 100));
        if (index === 0) {
            const nextFile = Math.max(20, Math.min(70, position));
            const nextMessage = Math.max(16, Math.min(45, fileWidth + messageWidth - nextFile));
            setFileWidth(nextFile);
            setMessageWidth(nextMessage);
        } else {
            const nextMessage = Math.max(16, Math.min(45, position - fileWidth));
            setMessageWidth(nextMessage);
        }
    };
    const renderSeparator = (index: 0 | 1, label: string) => <div
        role="separator" aria-label={label} aria-orientation="vertical" tabIndex={0}
        className="ide-resize-handle ide-resize-handle-x"
        onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            setResizing(true);
        }}
        onPointerMove={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeColumns(index, event.clientX);
        }}
        onPointerUp={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            setResizing(false);
        }}
        onPointerCancel={() => setResizing(false)}
        onLostPointerCapture={() => setResizing(false)}
    />;
    return <div ref={panelRef} tabIndex={-1} className="ide-content-surface flex flex-col h-full text-ui-sm/4 min-h-0" onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
        if ((event.target as HTMLElement).closest("input, textarea, [contenteditable=true]")) return;
        event.preventDefault(); event.stopPropagation();
        if (!revision && isRepository) void replayFileOperation(event.shiftKey);
    }}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-1 border-b border-ide-panel-border">
            <button type="button" tabIndex={0} data-allow-keyboard-focus className="flex shrink-0 items-center gap-1 whitespace-nowrap p-1 text-ide-text-secondary hover:text-ide-text-on-accent" onClick={() => {
                if (revision) {
                    focusCommitMessageOnReturn.current = true;
                    returnToLocal();
                } else {
                    focusCommitMessageEnd();
                }
            }}>本地更改 ({files.length})</button>
            <button
              type="button"
              title="刷新 Git 状态"
              disabled={operationsPending}
              className="flex shrink-0 items-center gap-1 whitespace-nowrap p-1 text-ide-text-secondary enabled:hover:text-ide-text-on-accent disabled:opacity-40 disabled:cursor-not-allowed"
              onClick={() => void run(refresh, false, "正在刷新 Git 状态")}
            >
              <RefreshCw size={14} aria-hidden="true" className={busy && stage === "正在刷新 Git 状态" ? "animate-spin" : ""} />
              <span>刷新 Git 状态</span>
            </button>
            <button type="button" title="刷新远程 Git 状态" disabled={operationsPending || !hasRemote} className="flex shrink-0 items-center gap-1 whitespace-nowrap p-1 text-ide-text-secondary enabled:hover:text-ide-text-on-accent disabled:opacity-40 disabled:cursor-not-allowed" onClick={() => void run(async () => {
                await gitApi.fetch(root);
                void refreshHistory();
                const [, behind] = await Promise.all([refreshStatus(), gitApi.behindCount(root)]);
                if (mounted.current) {
                    setBehindCount(behind);
                    setNotice(behind > 0 ? `发现远程更新（落后 ${behind} 个提交）` : "远程分支已是最新");
                }
            }, false, "正在刷新远程 Git 状态")}>
                <CloudSync size={14} aria-hidden="true" className={busy && stage === "正在刷新远程 Git 状态" ? "animate-pulse" : ""} />
                <span>刷新远程 Git 状态</span>
            </button>
            {revision && <span className="text-ide-text-secondary truncate">历史快照 {revision.id.slice(0, 8)}</span>}
        </div>
        {error && <p role="alert" tabIndex={-1} data-allow-text-selection className="text-ide-status-red px-2 whitespace-pre-wrap select-text">{error}</p>}
        {notice && <p role="status" className="text-ide-status-green px-2">{notice}</p>}
        <div className="flex h-7 shrink-0 items-center overflow-hidden px-2 text-ui-sm/4 text-ide-text-secondary">
            {busy ? <OperationProgress label={`${operation}${stage === operation ? "" : ` · ${stage}`}`} className="min-w-0 !flex-nowrap whitespace-nowrap" elapsedLabel="已用时" />
                : pending.size > 0 ? <OperationProgress label={`正在更新暂存区 · 共 ${pending.size} 个文件`} className="min-w-0 !flex-nowrap whitespace-nowrap" elapsedLabel="已用时" />
                    : <span role="status" className="truncate">{statusUpdatedAt ? <>暂存区状态更新于 <time dateTime={statusUpdatedAt.toISOString()} title={statusUpdatedAt.toLocaleString()} className="tabular-nums">{statusUpdatedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</time></> : isRepository === false ? "尚未初始化 Git 仓库" : "暂存区状态尚未更新"}</span>}
        </div>
        <div ref={columnsRef} className="flex flex-1 min-h-0 overflow-auto" style={resizing ? { cursor: "ew-resize", userSelect: "none" } : undefined}>
            <div className="min-w-0 min-h-0 shrink-0 overflow-hidden p-2 flex flex-col" style={{ width: `${fileWidth}%` }}>
                {revision ? loadingRevision ? <OperationProgress key={revision.id} label="正在读取提交文件" /> : <>
                    <p className="text-ide-text-muted mb-1">提交更改 ({revisionFiles.length})</p>
                    {!revisionFiles.length && <p className="text-ide-text-secondary">此提交没有文件差异</p>}
                    <GitFileTree key={revision.id} files={revisionFiles} renderFile={(file, name) => <button className={`flex items-center gap-2 text-left w-full py-1 ${file.status === "新增" ? "text-ide-status-green" : file.status === "删除" ? "text-ide-status-red" : "text-ide-link"}`} title={file.path} onClick={() => void run(() => openRevisionFile(file.path), false, "正在读取历史差异")}><span className="truncate">{name}</span><span className="shrink-0">{file.status}</span></button>} />
                </> : <>
                    {isRepository && <div role="status" aria-live="polite" className="mb-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 tabular-nums" title={skipLineStats ? undefined : "统计已勾选文件在暂存区中相对 HEAD 的文本行数；二进制文件不计入行数"}>
                        <span className="text-ide-text-secondary">已勾选 {selectedCount} 个文件</span>
                        {skipLineStats
                            ? <span className="text-ide-text-secondary">变更文件超过 {LINE_STATS_FILE_LIMIT} 个，已跳过行数统计</span>
                            : !pending.size && selectedCount > 0 && stats?.snapshot === statusUpdatedAt && !stats.totals
                            ? <span className="text-ide-status-red">行数统计失败</span>
                            : pending.size > 0 || !selectedStats ? <span className="text-ide-text-secondary">正在更新行数…</span> : <>
                            <span className="text-ide-status-green">新增 +{selectedStats.additions} 行</span>
                            <span className="text-ide-status-red">删除 -{selectedStats.deletions} 行</span>
                            {selectedStats.binary > 0 && <span className="text-ide-text-secondary">{selectedStats.binary} 个二进制文件不计行数</span>}
                        </>}
                    </div>}
                    {(mergeInProgress || conflictCount > 0) && <div className="mb-2 flex items-center gap-2 border border-ide-warning/60 p-2 text-ui-title">
                        <span className="flex-1 text-ide-warning">{conflictCount ? `待解决冲突：${conflictCount}` : "冲突已解决，可以完成合并"}</span>
                        <button disabled={operationsPending || conflictCount > 0} className="ide-button ide-button-primary rounded-sm px-2 py-1" onClick={() => void run(async () => { const id = await gitApi.finishMerge(root, message); setMergeInProgress(false); setMessage(""); setNotice(`合并完成 ${id.slice(0, 8)}`); }, true, "正在完成合并")}>完成合并</button>
                        <button disabled={operationsPending} className="ide-button ide-button-secondary rounded-sm px-2 py-1" onClick={() => void run(async () => { await gitApi.abortMerge(root); setMergeInProgress(false); setNotice("已中止合并"); }, true, "正在中止合并")}>中止</button>
                    </div>}
                    {!files.length && (isRepository === false ? <div className="flex flex-col items-start gap-2 text-ui-title text-ide-text-secondary">
                        <span>当前项目尚未初始化 Git 仓库。</span>
                        <button type="button" disabled={operationsPending} onClick={() => void initializeRepository()} className="ide-button ide-button-primary rounded-sm px-3 py-1.5">{busy ? "正在初始化..." : "初始化 Git"}</button>
                    </div> : !error && <p className="text-ide-text-secondary">{statusUpdatedAt ? "工作区干净" : "正在检查 Git 状态..."}</p>)}
                    <ContextMenu.Root open={!!contextMenuTargets} onOpenChange={open => { if (!open) setContextMenuTargets(null); }}>
                    <ContextMenu.Trigger asChild><div className="flex flex-1 min-h-0 flex-col">
                    <GitFileTree rootName={root.replace(/\\/g, "/").replace(/\/$/, "").split("/").pop() || root} rootPath={root} files={files} onContextMenu={(_event, targets) => {
                        if (!operationsPending) setContextMenuTargets(targets);
                    }} selection={selection} renderFile={(file, name) => <div className={`flex items-center gap-2 py-1 rounded-sm cursor-pointer ${file.conflict ? "text-ide-warning" : file.status === "新增" ? "text-ide-status-green" : file.status === "删除" ? "text-ide-status-red" : "text-ide-link"}`} onClick={() => void run(() => openDiff(file), false, "正在读取文件差异")}>
                        <input type="checkbox" className={`shrink-0 accent-ide-accent ${file.conflict ? "cursor-not-allowed" : busy || writing.has(file.path) ? "cursor-wait" : "cursor-pointer"}`} onClick={event => event.stopPropagation()} aria-label={`暂存 ${file.path}`} checked={selection.checked(file)} disabled={busy || writing.has(file.path) || file.conflict} onChange={e => stageMany([file], e.currentTarget.checked)} />
                        <span className="min-w-0 flex-1 truncate" title={file.path}>{name}</span>
                        <span className="shrink-0">{file.status}</span>
                        {file.conflict ? <button className="shrink-0 border border-ide-warning/60 px-1" onClick={event => { event.stopPropagation(); void openMergeEditor(file); }}>三方合并</button> : pending.has(file.path) ? <span className="text-ide-text-secondary shrink-0">暂存处理中…</span> : file.staged && <button className="shrink-0 text-ide-status-green" onClick={event => { event.stopPropagation(); void run(() => openDiff(file, true), false, "正在读取暂存差异"); }}>已暂存</button>}
                        {file.staged && file.unstaged && <span title="暂存后又有修改" className="text-ide-status-yellow">+修改</span>}
                    </div>} />
                    </div></ContextMenu.Trigger>
                    <ContextMenu.Portal><ContextMenu.Content data-panel-menu aria-label="文件操作" collisionPadding={8} className="ide-menu w-52 text-ui-sm/4">
                        <ContextMenu.Item disabled={operationsPending || !contextMenuTargets?.length} className="ide-menu-item" onSelect={() => contextMenuTargets && void fileAction(contextMenuTargets, "revert")}>{contextMenuTargets?.length && contextMenuTargets.length > 1 ? `回退所选 ${contextMenuTargets.length} 项` : contextMenuTargets?.[0]?.directory ? "回退目录下所有文件" : "回退文件"}</ContextMenu.Item>
                        <ContextMenu.Item disabled={operationsPending || !contextMenuTargets?.length || contextMenuTargets.some(target => target.path === ".gitignore")} className="ide-menu-item" onSelect={() => contextMenuTargets && void fileAction(contextMenuTargets, "ignore")}>加入 .gitignore</ContextMenu.Item>
                    </ContextMenu.Content></ContextMenu.Portal>
                    </ContextMenu.Root>
                </>}
            </div>
            {renderSeparator(0, "调整文件预览与提交说明宽度")}
            <div className="box-border min-w-[13rem] shrink-0 p-2 flex flex-col gap-2" style={{ width: `${messageWidth}%` }}>
                {revision ? (
                    <textarea
                        key={revision.id}
                        aria-label="历史提交说明"
                        value={revision.message}
                        readOnly
                        className="flex-1 min-h-12 resize-none ide-control p-2"
                    />
                ) : (
                    <textarea ref={textareaRef} aria-label="提交说明" value={message} onChange={e => { if (!e.currentTarget.readOnly) changeMessage(e.target.value); }} onKeyDown={navigateMessageHistory} onPointerDown={event => { if (!event.currentTarget.readOnly) setSpeechTarget({ kind: "git" }); }} onFocus={event => { if (!event.currentTarget.readOnly) setSpeechTarget({ kind: "git" }); }} title="↑/↓ 切换历史提交说明（首行/末行）" readOnly={busy} placeholder="提交说明…" className="flex-1 min-h-12 resize-none ide-control p-2" />
                )}
                <div className="flex justify-start gap-2">
                    <button className="git-submit-button ide-button ide-button-primary flex w-24 shrink-0 items-center justify-center gap-1 py-1" disabled={operationsPending || !!revision || !message.trim() || !selectedCount || conflictCount > 0} onClick={() => void run(async () => {
                        // 保存后重新读取工作区，避免遗漏编辑器或外部程序刚写入的修改。
                        gitApi.invalidateStatus(root);
                        const latest = await gitApi.status(root);
                        const selected = new Set(files.filter(file => file.staged).map(file => file.path));
                        const changed: string[] = [];
                        for (const file of latest) {
                            if (file.conflict) throw new Error(`请先解决文件冲突：${file.path}`);
                            if (file.staged !== selected.has(file.path)) throw new Error("暂存区已变化，请刷新 Git 状态后重试");
                            if (file.staged && file.unstaged) changed.push(file.path);
                            selected.delete(file.path);
                        }
                        if (selected.size) throw new Error("暂存区已变化，请刷新 Git 状态后重试");
                        if (changed.length) await gitApi.stageMany(root, changed, true);
                        const id = mergeInProgress ? await gitApi.finishMerge(root, message) : await gitApi.commit(root, message);
                        if (mergeInProgress) setMergeInProgress(false);
                        if (mounted.current) { changeMessage(""); setNotice(`提交成功 ${id.slice(0, 8)}`); }
                    }, true, "正在提交")}><GitCommit size={14} aria-hidden="true" />{busy && operation === "正在提交" ? "正在提交…" : "提交"}</button>
                    {hasRemote && behindCount > 0 && <button className="flex w-24 shrink-0 items-center justify-center gap-1 ide-button ide-button-secondary" disabled={operationsPending || !!revision || !files.every(file => !file.conflict)} title={`拉取远程分支（落后 ${behindCount} 个提交）；工作区有更改时需先提交或暂存`} onClick={() => void run(async () => {
                        const count = await gitApi.pull(root);
                        if (count && mounted.current) setMergeInProgress(true);
                        if (mounted.current) setNotice(count ? `已拉取远程更新（${count} 个提交）` : "当前分支已是最新");
                    }, true, "正在拉取")}><Download size={14} aria-hidden="true" />{busy && operation === "正在拉取" ? "正在拉取…" : "拉取"}</button>}
                    <button className="flex w-24 shrink-0 items-center justify-center gap-1 ide-button ide-button-primary" disabled={!hasRemote || operationsPending || !!revision || !log.some(commit => !commit.pushed)} title={hasRemote ? "推送当前分支到远程" : "请先在版本控制设置中配置远程仓库"} onClick={() => void run(async () => {
                        await gitApi.push(root);
                        if (mounted.current) setNotice("推送成功");
                    }, true, "正在推送")}><Upload size={14} aria-hidden="true" />{busy && operation === "正在推送" ? "正在推送…" : "推送"}</button>
                </div>
            </div>
            {renderSeparator(1, "调整提交说明与提交历史宽度")}
            <div className="flex-1 min-w-[16rem] shrink-0 min-h-0 flex flex-col p-2">
                <div className="group/history mb-2 flex h-6 shrink-0 items-center justify-between">
                    <span>提交历史</span>
                    {historyScrolled && <button
                        type="button"
                        title="回到提交历史顶部"
                        aria-label="回到提交历史顶部"
                        onClick={scrollHistoryToTop}
                        className="pointer-events-none opacity-0 group-hover/history:pointer-events-auto group-hover/history:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 flex h-6 w-6 items-center justify-center shrink-0 rounded-sm text-ide-text-secondary hover:bg-ide-hover hover:text-ide-text-on-accent active:bg-ide-selection-inactive"
                    >
                        <ArrowUpToLine size={14} aria-hidden="true" />
                    </button>}
                </div>
                <input type="search" aria-label="搜索提交说明" placeholder="搜索提交说明…" title="按提交说明筛选已加载的历史，支持加载更多" value={historyQuery} onChange={event => setHistoryQuery(event.target.value)} className="mb-2 w-full shrink-0 ide-control p-2" />
                <div ref={historyListRef} onScroll={event => setHistoryScrolled(event.currentTarget.scrollTop > 0)} className="min-h-0 flex-1 overflow-auto">
                {historyLoading && <p role="status" className="text-ide-text-secondary">正在加载提交历史…</p>}
                {historyError && <p role="alert" className="text-ide-status-red">{historyError}</p>}
                {!log.length && !historyLoading && !historyError && isRepository !== null && <p className="text-ide-text-secondary">暂无提交</p>}
                {!!log.length && !filteredLog.length && <p role="status" className="text-ide-text-secondary">已加载的历史中没有匹配的提交</p>}
                {filteredLog.map(c => <ContextMenu.Root key={c.id}><ContextMenu.Trigger asChild><button data-allow-text-selection className={`block w-full text-left border-l pl-3 pb-3 relative select-text hover:bg-ide-tree-hover ${revision?.id === c.id ? "border-ide-accent bg-ide-selection" : c.pushed ? "border-ide-success" : "border-ide-warning"}`} onClick={event => {
                    const selection = window.getSelection();
                    if (event.detail !== 0 && selection && !selection.isCollapsed
                        && ((selection.anchorNode && event.currentTarget.contains(selection.anchorNode))
                            || (selection.focusNode && event.currentTarget.contains(selection.focusNode)))) return;
                    void selectRevision(c);
                }} title={`${c.message}\n${c.pushed ? "已推送到远程" : "尚未推送到远程"}`} aria-pressed={revision?.id === c.id}>
                    <span className={`absolute -left-1 ${c.pushed ? "text-ide-success" : "text-ide-status-yellow"}`} aria-label={c.pushed ? "已推送" : "未推送"}>●</span>
                    <div className="git-commit-message" title={c.message}><code className={c.pushed ? "text-ide-success" : "text-ide-status-yellow"}>{c.id.slice(0, 8)}</code> {c.message.split("\n")[0]} <span className="text-ide-status-green">{c.refs.join(", ")}</span></div>
                    <div className="text-ide-text-secondary">{c.author} · {new Date(c.time * 1000).toLocaleString()}</div>
                    <div className="text-ide-text-muted">{c.parents.length ? `↳ ${c.parents.map(p => p.slice(0, 8)).join(" + ")}` : "根提交"}{c.parents.length > 1 ? " (合并)" : ""}</div>
                </button></ContextMenu.Trigger><ContextMenu.Portal><ContextMenu.Content data-panel-menu aria-label="提交操作" collisionPadding={8} className="ide-menu w-60 text-ui-sm/4">
                    <ContextMenu.Item className="ide-menu-item" onSelect={() => void copyCommitMessage(c)}><Copy size={14} />复制提交说明</ContextMenu.Item>
                    <ContextMenu.Item disabled={operationsPending} className="ide-menu-item" onSelect={() => void run(() => gitApi.openSnapshot(root, c.id), false, "正在打开历史快照")}><GitCommit size={14} />在隔离窗口查看完整项目</ContextMenu.Item>
                    {c.isHead && !c.pushed && <ContextMenu.Item disabled={operationsPending} className="ide-menu-item" onSelect={() => void undoCommit(c)}><Undo2 size={14} />撤销此提交</ContextMenu.Item>}
                    {c.isHead && c.pushed && hasRemote && <ContextMenu.Item disabled={operationsPending} className="ide-menu-item" onSelect={() => void undoPushedCommit(c)}><Undo2 size={14} />撤销并推送</ContextMenu.Item>}
                    {c.isHead && c.recoveryPatch && <ContextMenu.Item disabled={operationsPending || !hasRemote} className="ide-menu-item" onSelect={() => void restorePushedCommit(c)}><RotateCcw size={14} />恢复撤销内容</ContextMenu.Item>}
                </ContextMenu.Content></ContextMenu.Portal></ContextMenu.Root>)}
                {log.length === historyLimit.current && log.length < 2000 && <div className="flex justify-center py-2">
                    <button
                      type="button"
                      disabled={operationsPending || historyLoading}
                      onClick={() => void refreshHistory(log.length + 100)}
                      className="rounded-sm ide-button ide-button-secondary px-4 py-1.5"
                    >
                      加载更多
                    </button>
                </div>}
                </div>
            </div>
        </div>
    </div>;
}

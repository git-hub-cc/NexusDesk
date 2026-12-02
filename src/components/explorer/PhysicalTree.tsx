import type { TransferOptions } from "@/utils/api";
import type { TreeApi, NodeApi } from "react-arborist";
import type { FileTreeEntry } from "@/utils/fileTree";
import { isWithinPath, normalizePath, pathKey, samePath } from "@/utils/paths";
import { openWorkspaceFile } from "@/utils/workspaceFile";
import { canPreview, canReadAsText } from "@/utils/assets";
import { isSnapshot } from "@/utils/snapshot";
import { fileOperationHistory } from "@/utils/fileOperationHistory";
import { LocalHistoryDialog } from "@/components/editor/LocalHistoryDialog";
import { GitHistoryDialog } from "@/components/editor/GitHistoryDialog";
import { useDeleteConfirmation } from "./useDeleteConfirmation";
import { CreateNameDialog, validateEntryName } from "./CreateNameDialog";
import * as ContextMenu from "@/utils/nativeMenu";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import React, { useState, useEffect, useRef } from "react";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Tree, type NodeRendererProps } from "react-arborist";
import { ChevronRight, ChevronDown, AlertTriangle, Copy, X, Square } from "lucide-react";
import { useWorkspaceStore, flushPendingWrites } from "@/stores/workspaceStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { useLayoutStore } from "@/stores/layoutStore";
import { fsApi, gitApi, videoApi } from "@/utils/api";
import { findGitTreeLocation } from "@/utils/gitTreeLocation";
import { documentExtension, isConvertibleDocument, isOcrDocument } from "@/utils/documentConverter";
import { useElementSize } from "@/hooks/useElementSize";
import { openContextMenuFromKeyboard } from "@/utils/contextMenu";

import { FileIcon } from "./FileIcon";
import { setFileTreeDragImage } from "./FileTreeDragImage";
import { selectTreeNode, activateTreeFile } from "./treeInteraction";
import { useTreeSpeedSearch } from "./useTreeSpeedSearch";
import { useTreeOpenState } from "./useTreeOpenState";
import { registerLinkDirectoryTarget } from "@/utils/linkDirectoryTarget";
import { treeStatusFor, statusLabels } from "@/utils/fileTreeAppearance";
import { isRemotePath, remotePath, remoteUri } from "@/utils/remote";
import { ANDROID_FILE_TYPE, downloadAndroidFiles, parseAndroidFiles, readAndroidClipboard, type AndroidFiles } from "@/utils/androidTransfer";

type PhysicalNodeRenderer = (props: NodeRendererProps<FileTreeEntry>) => React.ReactElement;
const PhysicalNodeContext = React.createContext<PhysicalNodeRenderer | null>(null);

// 保持组件类型稳定，避免选中状态更新卸载已打开的菜单。
function PhysicalTreeNode(props: NodeRendererProps<FileTreeEntry>) {
    const renderNode = React.useContext(PhysicalNodeContext);
    return renderNode ? renderNode(props) : null;
}

export const PhysicalTree: React.FC = React.memo(() => {
    const rootPath = useWorkspaceStore(state => state.rootPath);
    const setSearchScopePath = useWorkspaceStore(state => state.setSearchScopePath);
    const remote = isRemotePath(rootPath);
  const { confirmDelete, showDeletionBlocked, confirmationDialog } = useDeleteConfirmation(rootPath);
  const treeStatuses = useWorkspaceStore(state => state.treeStatuses);
  const fileTreeData = useWorkspaceStore(state => state.fileTreeData);
  const openTab = useWorkspaceStore(state => state.openTab);
  const movePhysicalEntry = useWorkspaceStore(state => state.movePhysicalEntry);
  const copyFileToPhysical = useWorkspaceStore(state => state.copyFileToPhysical);
  const createPhysicalFile = useWorkspaceStore(state => state.createPhysicalFile);
  const createPhysicalFolder = useWorkspaceStore(state => state.createPhysicalFolder);
  const loadDirectory = useWorkspaceStore(state => state.loadDirectory);
  const locateSignal = useWorkspaceStore(state => state.locateSignal);
    const [containerRef, { width, height }] = useElementSize<HTMLDivElement>();
    const [isCreating, setIsCreating] = useState<"file" | "folder" | null>(null);
    const [targetDir, setTargetDir] = useState<string | null>(null);
    const [selectedDir, setSelectedDir] = useState<string | null>(null);
    const [selection, setSelection] = useState<{ path: string; file: boolean }[]>([]);
    const [selectedPath, setSelectedPath] = useState<string | null>(null);
    const [pastedSelection, setPastedSelection] = useState<{ project: string; directory: string; paths: string[] } | null>(null);
    const [renamePath, setRenamePath] = useState<string | null>(null);
    const busy = useRef(false);
    const [converting, setConverting] = useState(false);
    const [convertingPath, setConvertingPath] = useState<string | null>(null);
    const [ocrProgress, setOcrProgress] = useState<string | null>(null);
    const ocrController = useRef<AbortController | null>(null);
    useEffect(() => () => ocrController.current?.abort(), []);
    const [historyPath, setHistoryPath] = useState<string | null>(null);
    const [gitHistoryPath, setGitHistoryPath] = useState<string | null>(null);
    const [error, setError] = useState("");
    const [locateNotice, setLocateNotice] = useState<{ message: string; path: string } | null>(null);
    const [dragOverPath, setDragOverPath] = useState<string | null>(null);
    const [codexInstalled, setCodexInstalled] = useState(false);
    const creatingFromMenu = useRef(false);
    const createdFile = useRef<{ path: string; pane: "left" | "right" } | null>(null);
    const treeRef = useRef<TreeApi<FileTreeEntry> | null>(null);
    const speedSearch = useTreeSpeedSearch(treeRef, rootPath);
    const resetSpeedSearch = speedSearch.reset;
    const treeOpenState = useTreeOpenState(treeRef, rootPath, "physical", fileTreeData);
    const draggedPhysicalRef = useRef<string | null>(null);
    const parent = (path: string) => path.replace(/[/\\][^/\\]+$/, "").replace(/^([A-Za-z]:)$/, "$1/");

    useEffect(() => {
        if (!pastedSelection || pastedSelection.project !== rootPath) return;
        const normalize = pathKey;
        let attempts = 0;
        const timer = window.setInterval(() => {
            const tree = treeRef.current;
            tree?.get(pastedSelection.directory)?.open();
            const paths = new Set(pastedSelection.paths.map(normalize));
            const nodes = (tree?.visibleNodes ?? []).filter((node: NodeApi<FileTreeEntry>) => paths.has(normalize(node.id)));
            if (nodes.length === paths.size || ++attempts >= 20) {
                window.clearInterval(timer);
                if (nodes.length) {
                    const first = nodes[0].id;
                    tree?.setSelection({ ids: nodes.map((node: NodeApi<FileTreeEntry>) => node.id), anchor: first, mostRecent: first });
                    tree?.focus(first, { scroll: false });
                    void tree?.scrollTo(first);
                    setSelectedPath(first);
                    setSelectedDir(nodes[0].isLeaf ? parent(first) : first);
                }
                setPastedSelection(null);
            }
        }, 50);
        return () => window.clearInterval(timer);
    }, [pastedSelection, rootPath]);

    // 命令发现可能启动 shell，不应在打开菜单的流程中执行。
    useEffect(() => {
        let active = true;
        setCodexInstalled(false);
        if (rootPath && !remote) {
            void invoke("check_terminal_command", { command: "codex", cwd: rootPath }).then(
                () => { if (active) setCodexInstalled(true); },
                () => { if (active) setCodexInstalled(false); },
            );
        }
        return () => { active = false; };
    }, [rootPath, remote]);

    // 冲突处理状态
    const [conflictState, setConflictState] = useState<{
        type: "DIR" | "FILE";
        path: string;
        action: "move" | "copy";
        sourcePath: string;
        targetDir: string;
        opts: TransferOptions;
        resolve: (opts: TransferOptions) => void;
        reject: () => void;
    } | null>(null);

    useEffect(() => {
        fileOperationHistory.selectProject(rootPath);
        setSelection([]); setRenamePath(null); setHistoryPath(null);
        setSearchScopePath(null);
        setSelectedPath(null); setSelectedDir(null); setTargetDir(null); setIsCreating(null); setError("");
        setConflictState(null);
    }, [rootPath, setSearchScopePath]);

    useEffect(() => {
        const { focusedPane, activeLeftTabId, activeRightTabId, leftTabs, rightTabs, locateGitFile, locatePath } = useWorkspaceStore.getState();
        setLocateNotice(null);
        if (locateSignal === 0 || !rootPath) return;
        let cancelled = false;
        let timer: number | undefined;
        const isCurrent = () => !cancelled && useWorkspaceStore.getState().rootPath === rootPath
            && useWorkspaceStore.getState().locateSignal === locateSignal;
        const select = (path: string, directory: string, revealFolder = false, done?: (selected: boolean) => void) => {
            const attempt = (remaining: number) => {
                if (!isCurrent()) return;
                const tree = treeRef.current;
                tree?.openParents(path);
                if (tree?.get(path)) {
                    if (revealFolder) tree.open(path);
                    tree.select(path, { focus: !locateGitFile });
                    setSelectedPath(path);
                    setSelectedDir(directory);
                    done?.(true);
                } else if (remaining > 0) {
                    timer = window.setTimeout(() => attempt(remaining - 1), 50);
                } else {
                    done?.(false);
                }
            };
            attempt(10);
        };
        const cleanup = () => { cancelled = true; window.clearTimeout(timer); };
        if (locateGitFile) {
            resetSpeedSearch();
            const report = (message: string) => {
                if (isCurrent()) setLocateNotice({ message, path: locateGitFile.path });
            };
            void (async () => {
                try {
                    const path = await gitApi.worktreeFilePath(locateGitFile.root, locateGitFile.path);
                    if (!isCurrent()) return;
                    const result = await findGitTreeLocation(rootPath, path, dir => loadDirectory(dir, false, true), isCurrent);
                    if (result.kind === "file") {
                        select(result.entry.id, result.parent, false, selected => {
                            if (!selected) report("文件树未能显示此文件。");
                        });
                    } else if (result.kind === "missing" && result.directory) {
                        const directory = result.directory.id;
                        const label = normalizePath(directory).slice(normalizePath(rootPath).replace(/\/$/, "").length + 1);
                        select(directory, directory, true, selected => report(selected
                            ? `当前工作区中没有此文件，已定位到 ${label}/。`
                            : "当前工作区中没有此文件，文件树未能显示上级目录。"));
                    } else if (result.kind === "missing") {
                        report("当前工作区中没有此文件，也没有可定位的上级目录。");
                    } else if (result.kind === "outside") {
                        report("文件路径不在当前打开的项目范围内。");
                    } else if (result.kind === "unavailable") {
                        report("无法读取工作区目录。");
                    }
                } catch (error) { report(`无法定位文件：${String(error)}`); }
            })();
            return cleanup;
        }
        const activeTabId = focusedPane === "left" ? activeLeftTabId : activeRightTabId;
        const tabs = focusedPane === "left" ? leftTabs : rightTabs;
        const activeTab = tabs.find(t => t.id === activeTabId);
        const targetPath = locatePath ?? activeTab?.path;
        if (!targetPath) return;
        const targetDir = parent(targetPath);

        const expandParents = async () => {
            const ancestors: string[] = [];
            let curr = targetDir;
            const normalizedRoot = pathKey(rootPath);

            while (curr) {
                const normalizedCurr = pathKey(curr);
                if (!isWithinPath(curr, rootPath)) break;
                ancestors.unshift(curr);
                if (normalizedCurr === normalizedRoot) break;
                const next = parent(curr);
                if (next === curr) break;
                curr = next;
            }

            for (const dir of ancestors) {
                await loadDirectory(dir);
                if (!isCurrent()) return;
                treeRef.current?.open(dir);
            }
            select(targetPath, targetDir);
        };

        void expandParents();
        return cleanup;
    }, [locateSignal, rootPath, loadDirectory, resetSpeedSearch]);

    const beginCreate = (kind: "file" | "folder", directory = selectedDir ?? rootPath) => {
        creatingFromMenu.current = true;
        setTargetDir(directory); setError(""); setIsCreating(kind);
    };
    const compare = async (path: string, source: string) => {
        setError("");
        if (!source || source === path) return;
        try {
            const read = async (file: string) => {
                const state = useWorkspaceStore.getState();
                const tab = [...state.leftTabs, ...state.rightTabs].find(tab => samePath(tab.path, file) && tab.diff === undefined && !tab.revision);
                return tab?.content ?? await fsApi.readFile(file);
            };
            const [left, right] = await Promise.all([read(source), read(path)]);
            const diff = await fsApi.compareText(left, right);
            openTab({ id: `compare:${JSON.stringify([source, path])}`, path, title: `${source} ↔ ${path}`, diff, diffLabels: [source, path] });
        } catch (error) { setError(`对比失败：${String(error)}`); }
    };

    const runOperation = async (action: () => Promise<void>) => {
        if (busy.current) return;
        busy.current = true; setError("");
        fileOperationHistory.beginGroup();
        try { await action(); } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.startsWith("无法删除目录：")) showDeletionBlocked(message);
            else if (message !== "CANCELLED") setError(String(error));
        }
        finally { fileOperationHistory.endGroup(); busy.current = false; }
    };

    const handleConvertToMd = (sourcePath: string, ocr = false) => runOperation(async () => {
        const project = rootPath;
        const controller = ocr ? new AbortController() : null;
        if (controller) {
            ocrController.current = controller;
            setOcrProgress("正在准备 OCR 识别...");
        }
        setConverting(true);
        try {
            const extension = documentExtension(sourcePath);
            const directory = parent(sourcePath);
            let path: string;
            let content: string;
            if (controller) {
                const bytes = await fsApi.readBinaryFile(sourcePath);
                content = await (await import("@/utils/documentOcr")).convertDocumentWithOcr(new Uint8Array(bytes), extension, {
                    signal: controller.signal,
                    onProgress: (page, total) => setOcrProgress(`正在识别，第 ${page} / ${total} 页`),
                });
                if (controller.signal.aborted) throw new Error("CANCELLED");
                const name = sourcePath.split(/[/\\]/).pop()!.replace(/\.[^.]+$/, ".ocr.md");
                path = await fsApi.importFile(directory, name, Array.from(new TextEncoder().encode(content)));
            } else {
                ({ path, content } = await invoke<{ path: string; content: string }>("convert_document_to_markdown", { path: sourcePath }));
            }
            if (useWorkspaceStore.getState().rootPath !== project) return;
            await loadDirectory(directory, false, true);
            if (useWorkspaceStore.getState().rootPath !== project) return;
            treeRef.current?.get(directory)?.open();
            openTab({ id: path, title: path.split(/[/\\]/).pop()!, path, content, isDirty: false });
        } finally {
            setConverting(false);
            if (controller) {
                ocrController.current = null;
                setOcrProgress(null);
            }
        }
    });

    const handleConvertMkvToMp4 = (sourcePath: string) => runOperation(async () => {
        setConverting(true);
        setConvertingPath(sourcePath);
        try {
            await videoApi.convertMkvToMp4(sourcePath);
            await loadDirectory(parent(sourcePath), false, true);
            setError("");
        } finally {
            setConverting(false);
            setConvertingPath(null);
        }
    });

    const cancelConvertMkvToMp4 = async () => {
        if (!convertingPath) return;
        try { await videoApi.cancelMkvToMp4(convertingPath); }
        catch (error) { setError(String(error)); }
    };

    const handleTransferWithConflict = async (action: "move" | "copy", sourcePath: string, targetDir: string, initialOpts: TransferOptions = {}) => {
        let currentOpts = { ...initialOpts };
        while (true) {
            try {
                if (action === "move") {
                    if (await movePhysicalEntry(sourcePath, targetDir, undefined, currentOpts)) {
                        setError("文件已移动，正在重试索引更新");
                    }
                } else {
                    await copyFileToPhysical(sourcePath, targetDir, currentOpts);
                }
                break;
            } catch (error) {
                const msg = String(error);
                if (msg.startsWith("CONFLICT:DIR:")) {
                    const conflictPath = msg.replace("CONFLICT:DIR:", "");
                    currentOpts = await new Promise<TransferOptions>((resolve, reject) => {
                        setConflictState({
                            type: "DIR", path: conflictPath, action, sourcePath, targetDir, opts: currentOpts,
                            resolve: (opts) => { setConflictState(null); resolve(opts); },
                            reject: () => { setConflictState(null); reject(new Error("CANCELLED")); }
                        });
                    });
                } else if (msg.startsWith("CONFLICT:FILE:")) {
                    const conflictPath = msg.replace("CONFLICT:FILE:", "");
                    currentOpts = await new Promise<TransferOptions>((resolve, reject) => {
                        setConflictState({
                            type: "FILE", path: conflictPath, action, sourcePath, targetDir, opts: currentOpts,
                            resolve: (opts) => { setConflictState(null); resolve(opts); },
                            reject: () => { setConflictState(null); reject(new Error("CANCELLED")); }
                        });
                    });
                } else {
                    throw error;
                }
            }
        }
    };

    const canOperatePath = (path: string) => !rootPath || !samePath(path, rootPath);
    const operationPaths = (fallback: string) => {
        const paths: string[] = (treeRef.current?.selectedNodes ?? []).map((node: NodeApi<FileTreeEntry>) => node.data.id);
        const candidates = (paths.includes(fallback) ? paths : [fallback]).filter(canOperatePath);
        const normalize = pathKey;
        // 已选中的父节点已经包含其选中的后代节点。
        return candidates.filter(path => !candidates.some(other => other !== path && normalize(path).startsWith(normalize(other) + "/")));
    };
    const paste = (directory: string, files: File[] = [], text?: string) => runOperation(async () => {
        const project = rootPath;
        const pastedPaths: string[] = [];
        const selectPasted = () => {
            if (pastedPaths.length && useWorkspaceStore.getState().rootPath === project) {
                setPastedSelection({ project: project!, directory, paths: pastedPaths });
            }
        };
        if (remote) throw new Error("远程文件传输请通过终端操作");
        const system = await fsApi.readFileClipboard();
        const android = !system.paths.length ? await readAndroidClipboard(text) : null;
        if (android) {
            try { await downloadAndroidFiles(android, directory, path => pastedPaths.push(path)); }
            finally { await loadDirectory(directory, false, true); treeRef.current?.get(directory)?.open(); selectPasted(); }
            return;
        }
        if (!system.paths.length) {
            // 截图和复制的浏览器图片包含二进制数据，而非 CF_HDROP 路径。
            if (!files.length && text === undefined && navigator.clipboard?.read) {
                for (const item of await navigator.clipboard.read()) {
                    if (item.types.includes("text/plain")) text = await (await item.getType("text/plain")).text();
                    const type = item.types.find(type => type.startsWith("image/"));
                    if (type) {
                        const extension = type === "image/jpeg" ? "jpg" : type === "image/svg+xml" ? "svg" : type.split("/")[1];
                        files.push(new File([await item.getType(type)], `image-${Date.now()}.${extension}`, { type }));
                    }
                }
            }
            if (!files.length) {
                const query = (text ?? await navigator.clipboard.readText()).trim();
                if (query) { speedSearch.search(query); return; }
                throw new Error("剪贴板中没有可搜索的文本或可粘贴的文件、目录、图片。");
            }
            try {
                for (const file of files) {
                    pastedPaths.push(await fsApi.importFile(directory, file.name || `image-${Date.now()}.png`, Array.from(new Uint8Array(await file.arrayBuffer()))));
                }
            } finally {
                await loadDirectory(directory, false, true);
                treeRef.current?.get(directory)?.open();
                selectPasted();
            }
            return;
        }
        const remaining = [...system.paths];
        try {
            for (const path of system.paths) {
                if (system.cut && !remote) await handleTransferWithConflict("move", path, directory);
                else await handleTransferWithConflict("copy", path, directory);
                pastedPaths.push(`${directory.replace(/[/\\]$/, "")}/${path.split(/[/\\]/).pop()}`);
                remaining.shift();
            }
        } finally {
            if (system.cut) await fsApi.updateFileClipboard(remaining, true, system.sequence);
            treeRef.current?.get(directory)?.open();
            selectPasted();
        }
    });
    const copy = (path: string, cut: boolean) => runOperation(async () => {
        if (remote) { await navigator.clipboard.writeText(remotePath(path).path); return; }
        const paths = operationPaths(path);
        if (!paths.length) return;
        if (!isSnapshot) await flushPendingWrites();
        await fsApi.writeFileClipboard(paths, cut);
    });
    const importFromDialog = (directory: string) => runOperation(async () => {
        const paths = await open({ multiple: true, directory: false, title: "复制文件到当前目录" });
        for (const path of typeof paths === "string" ? [paths] : paths ?? []) await handleTransferWithConflict("copy", path, directory);
        treeRef.current?.get(directory)?.open();
    });
    const beginRename = (path: string) => {
        if (!canOperatePath(path)) return;
        creatingFromMenu.current = true;
        setRenamePath(path);
    };
    const remove = (path: string) => runOperation(async () => {
        const paths = operationPaths(path);
        if (!paths.length) return;
        if (!await confirmDelete({ title: "删除文件", description: `即将删除选中的 ${paths.length} 个项目及其全部内容。`, paths, permanent: remote, confirmLabel: "删除" })) return;
        try {
            for (const target of paths) await useWorkspaceStore.getState().deletePhysicalEntry(target);
        } finally {
            treeRef.current?.deselectAll();
            setSelectedPath(null); setSelectedDir(parent(path));
        }
    });

    const handleNodeClick = async (node: NodeApi<FileTreeEntry>) => {
        setSelectedPath(node.data.id);
        setSelectedDir(node.isLeaf ? parent(node.data.id) : node.data.id);
        if (!node.isLeaf) {
      node.toggle();
      return;
    }

        if (node.isLeaf) {
            try {
                const path = node.data.id;
                if (!path.startsWith("android://") && !canReadAsText(path) && !canPreview(path) && !isRemotePath(path)) {
                    await openPath(path);
                } else {
                    await openWorkspaceFile(path, { title: node.data.name });
                }
            } catch (error) {
                setError(`打开文件失败：${String(error)}`);
            }
        }
    };

    const receiveAndroidFiles = (data: AndroidFiles, directory: string) => runOperation(async () => {
        const project = rootPath;
        const paths: string[] = [];
        try { await downloadAndroidFiles(data, directory, path => paths.push(path)); }
        finally {
            await loadDirectory(directory, false, true);
            if (useWorkspaceStore.getState().rootPath === project) {
                treeRef.current?.get(directory)?.open();
                if (paths.length) setPastedSelection({ project: project!, directory, paths });
            }
        }
    });

    const handleDragStart = (e: React.DragEvent, node: NodeApi<FileTreeEntry>) => {
        e.stopPropagation();
        const isSelected = selection.some(s => s.path === node.data.id);
        const paths = isSelected ? selection.map(s => s.path) : [node.data.id];

        e.dataTransfer.setData("application/x-nexusdesk-file", node.data.id);
        e.dataTransfer.setData("application/x-nexusdesk-files", JSON.stringify(paths));
        e.dataTransfer.effectAllowed = "all";
        draggedPhysicalRef.current = node.data.id;

        if (paths.length > 1) setFileTreeDragImage(e.dataTransfer, selection, node.data.id);
    };

    const handleDragOver = (e: React.DragEvent, node?: NodeApi<FileTreeEntry>) => {
        if (e.dataTransfer.types.includes(ANDROID_FILE_TYPE)) {
            e.preventDefault(); e.stopPropagation();
            e.dataTransfer.dropEffect = remote || isSnapshot ? "none" : "copy";
            if (!remote && !isSnapshot) setDragOverPath(node ? (node.isLeaf ? parent(node.data.id) : node.data.id) : rootPath);
            return;
        }
        if (e.dataTransfer.types.some(type => ["Files", "application/x-nexusdesk-file", "application/x-nexusdesk-files", "application/x-nexusdesk-logical-file"].includes(type))) {
            e.preventDefault();
            e.stopPropagation();

            const target = node ? (node.isLeaf ? parent(node.data.id) : node.data.id) : rootPath;
            const dragged = draggedPhysicalRef.current;
            let invalidTarget = false;

            if (dragged && target && (e.dataTransfer.types.includes("application/x-nexusdesk-file") || e.dataTransfer.types.includes("application/x-nexusdesk-files"))) {
                const d = dragged.replace(/\\/g, "/");
                const t = target.replace(/\\/g, "/");
                const p = parent(d).replace(/\\/g, "/");
                if (isWithinPath(t, d) || samePath(t, p)) {
                    invalidTarget = true;
                    setDragOverPath(null);
                    e.dataTransfer.dropEffect = "none";
                }
            }
            if (!invalidTarget) setDragOverPath(target);

            e.dataTransfer.dropEffect = e.dataTransfer.types.includes("application/x-nexusdesk-logical-file") ? "copy" : "move";
        }
    };

    const handleDrop = (e: React.DragEvent, node?: NodeApi<FileTreeEntry>) => {
        setDragOverPath(null);
        draggedPhysicalRef.current = null;
        const target = node ? (node.isLeaf ? parent(node.data.id) : node.data.id) : rootPath;
        if (e.dataTransfer.types.includes(ANDROID_FILE_TYPE)) {
            e.preventDefault(); e.stopPropagation();
            if (!target || remote || isSnapshot) return;
            const android = parseAndroidFiles(e.dataTransfer.getData(ANDROID_FILE_TYPE));
            if (!android) { setError("无效的安卓文件拖拽数据"); return; }
            void receiveAndroidFiles(android, target);
            return;
        }
        const logical = e.dataTransfer.getData("application/x-nexusdesk-logical-file");
        const physicalFilesStr = e.dataTransfer.getData("application/x-nexusdesk-files");
        const physical = e.dataTransfer.getData("application/x-nexusdesk-file");
        const files = Array.from(e.dataTransfer.files);

        if (target && !logical && !physical && !physicalFilesStr && files.length) {
            e.preventDefault(); e.stopPropagation();
            void runOperation(async () => {
                try {
                    for (const file of files) await fsApi.importFile(target, file.name, Array.from(new Uint8Array(await file.arrayBuffer())));
                } finally { await loadDirectory(target, false, true); treeRef.current?.get(target)?.open(); }
            });
            return;
        }
        if (!target || (!logical && !physical && !physicalFilesStr)) return;
        e.preventDefault();
        e.stopPropagation();

        if (logical) {
            void runOperation(() => handleTransferWithConflict("copy", logical, target));
        } else {
            let physicalPaths: string[] = [];
            if (physicalFilesStr) {
                try { physicalPaths = JSON.parse(physicalFilesStr); } catch { /* 不是有效的内部拖拽数据时，继续检查其他拖拽格式。 */ }
            } else if (physical) {
                physicalPaths = [physical];
            }

            if (physicalPaths.length > 0) {
                void runOperation(async () => {
                    for (const p of physicalPaths) {
                        const d = p.replace(/\\/g, "/");
                        const t = target.replace(/\\/g, "/");
                        const parentDir = parent(d).replace(/\\/g, "/");
                        if (isWithinPath(t, d) || samePath(t, parentDir)) continue;
                        await handleTransferWithConflict("move", p, target);
                    }
                });
            }
        }
    };

    const handleCreate = async (name: string) => {
        if (!targetDir || !isCreating) return;
        const project = rootPath;
        const path = `${targetDir.replace(/[/\\]$/, "")}/${name}`;
        if (isCreating === "file") {
            await createPhysicalFile(path);
            if (useWorkspaceStore.getState().rootPath !== project) return;
            const pane = useWorkspaceStore.getState().focusedPane;
            openTab({ id: normalizePath(path), title: name, path, content: "", isDirty: false });
            createdFile.current = { path, pane };
        } else await createPhysicalFolder(path);
        if (useWorkspaceStore.getState().rootPath === project) treeRef.current?.get(targetDir)?.open();
    };

    if (!rootPath) {
        return <div className="explorer-tree h-full p-4 text-xs text-gray-500 text-center">未打开项目。<br/>请点击“打开项目...”选择目录。</div>;
    }

    const status = (path: string) => treeStatusFor(path, treeStatuses);
    const multiple = selection.length > 1;
    const comparable = selection.length === 2 && selection.every(entry => entry.file);
    const compareSelection = () => {
        if (comparable) void compare(selection[1].path, selection[0].path);
    };

    const withContextMenu = (path: string, directory: boolean, children: React.ReactElement) => (
        <ContextMenu.Root key={path}>
            <ContextMenu.Trigger asChild onContextMenu={event => {
                event.stopPropagation();
                if (path === rootPath) {
                    treeRef.current?.deselectAll();
                    setSelectedPath(null);
                    setSelectedDir(null);
                }
                setSelectedPath(path);
                setSelectedDir(directory ? path : parent(path));
            }}>
                {children}
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
            <ContextMenu.Content collisionPadding={8} aria-label="项目文件操作" className="ide-menu w-60 text-xs" onCloseAutoFocus={event => {
                    if (creatingFromMenu.current) { event.preventDefault(); creatingFromMenu.current = false; }
                }}>
                {isSnapshot ? <>
                    <ContextMenu.Item className="ide-menu-item" onSelect={() => void copy(path, false)}>复制 <span className="ml-auto text-gray-500">Ctrl+C</span></ContextMenu.Item>
                    <ContextMenu.Item className="ide-menu-item" onSelect={() => {
                        void (directory ? openPath(path) : revealItemInDir(path)).catch(error => setError(String(error)));
                    }}>打开所在位置</ContextMenu.Item>
                </> : <>
                <ContextMenu.Item className="ide-menu-item" onSelect={() => beginCreate("file", directory ? path : parent(path))}>新建文件...</ContextMenu.Item>
                <ContextMenu.Item className="ide-menu-item" onSelect={() => beginCreate("folder", directory ? path : parent(path))}>新建文件夹...</ContextMenu.Item>
                <ContextMenu.Item className="ide-menu-item" onSelect={() => void importFromDialog(directory ? path : parent(path))}>导入文件...</ContextMenu.Item>
                {!directory && <ContextMenu.Item disabled={remote} className="ide-menu-item" onSelect={() => { void openPath(path).catch(error => setError(String(error))); }}>打开文件（系统程序）</ContextMenu.Item>}
                {!directory && isConvertibleDocument(path) && <ContextMenu.Item disabled={remote || multiple || converting} className="ide-menu-item text-ide-accent" onSelect={() => void handleConvertToMd(path)}>提取为 Markdown...</ContextMenu.Item>}
                {!directory && isOcrDocument(path) && <ContextMenu.Item disabled={remote || multiple || converting} className="ide-menu-item text-ide-accent" onSelect={() => void handleConvertToMd(path, true)}>提取为 Markdown（OCR）...</ContextMenu.Item>}
                {!directory && /\.mkv$/i.test(path) && <ContextMenu.Item disabled={remote || multiple || converting} className="ide-menu-item text-ide-accent" onSelect={() => void handleConvertMkvToMp4(path)}>转换为 MP4...</ContextMenu.Item>}
                <ContextMenu.Item disabled={remote} className="ide-menu-item" onSelect={() => {
                    const action = directory ? openPath(path) : revealItemInDir(path);
                    void action.catch(error => setError(`打开目录失败：${String(error)}`));
                }}>打开所在目录</ContextMenu.Item>
                <ContextMenu.Item className="ide-menu-item" onSelect={() => {
                    const dir = directory ? path : parent(path);
                    const { profiles, createSession } = useTerminalStore.getState();
                    const profile = profiles.find(p => p.id === "shell") || { id: "shell", name: "终端", command: "" };
                    createSession(profile, dir);
                    useLayoutStore.getState().openBottomPanel("terminal");
                }}>打开所在目录（在终端）</ContextMenu.Item>
                {!remote && codexInstalled && <ContextMenu.Item className="ide-menu-item" onSelect={() => {
                    const dir = directory ? path : parent(path);
                    void useTerminalStore.getState().createSession({ id: "codex", name: "Codex", command: "codex" }, dir).then(started => {
                        if (started) useLayoutStore.getState().openBottomPanel("terminal");
                        else setError(useTerminalStore.getState().launchError);
                    });
                }}>打开所在目录（在Codex）</ContextMenu.Item>}
                <ContextMenu.Item className="ide-menu-item" onSelect={() => void loadDirectory(directory ? path : parent(path), false, true)}>刷新目录</ContextMenu.Item>
                {remote && path === rootPath && <ContextMenu.Item className="ide-menu-item" onSelect={() => void useWorkspaceStore.getState().setProject(remoteUri(remotePath(path).id, "/"))}>浏览服务器根目录</ContextMenu.Item>}
                <ContextMenu.Separator className="h-px my-1 bg-ide-panel-border" />
                <ContextMenu.Item disabled={multiple || !canOperatePath(path)} className="ide-menu-item" onSelect={() => beginRename(path)}>重命名... <span className="ml-auto text-gray-500">F2</span></ContextMenu.Item>
                <ContextMenu.Item disabled={!canOperatePath(path)} className="ide-menu-item" onSelect={() => void copy(path, false)}>{remote ? "复制远程路径" : "复制"} <span className="ml-auto text-gray-500">Ctrl+C</span></ContextMenu.Item>
                <ContextMenu.Item disabled={remote || !canOperatePath(path)} className="ide-menu-item" onSelect={() => void copy(path, true)}>剪切 <span className="ml-auto text-gray-500">Ctrl+X</span></ContextMenu.Item>
                <ContextMenu.Item className="ide-menu-item" onSelect={() => void paste(directory ? path : parent(path))}>粘贴 <span className="ml-auto text-gray-500">Ctrl+V</span></ContextMenu.Item>
                <ContextMenu.Item disabled={!canOperatePath(path)} className="ide-menu-item" onSelect={() => { creatingFromMenu.current = true; void remove(path); }}>删除... <span className="ml-auto text-gray-500">Delete</span></ContextMenu.Item>
                {multiple && <ContextMenu.Item disabled={!comparable} className="ide-menu-item" onSelect={compareSelection}>比较文件 <span className="ml-auto text-gray-500">Ctrl+D</span></ContextMenu.Item>}
                {!directory && <>
                    <ContextMenu.Item className="ide-menu-item" disabled={remote || multiple} onSelect={() => setHistoryPath(path)}>本地历史...</ContextMenu.Item>
                    <ContextMenu.Item className="ide-menu-item" disabled={remote || multiple} onSelect={() => setGitHistoryPath(path)}>Git 历史...</ContextMenu.Item>
                </>}
                </>}
            </ContextMenu.Content>
            </ContextMenu.Portal>
        </ContextMenu.Root>
    );

    return <>{confirmationDialog}{gitHistoryPath && <GitHistoryDialog key={gitHistoryPath} path={gitHistoryPath} onClose={() => setGitHistoryPath(null)} />}{historyPath && <LocalHistoryDialog key={historyPath} path={historyPath} onClose={() => setHistoryPath(null)} />}{withContextMenu(rootPath, true,
        <div tabIndex={0} className="explorer-tree flex flex-col h-full"
            onKeyDownCapture={speedSearch.onKeyDownCapture} onClick={event => {
            // 点击树的根节点或背景时清除子节点选中状态，
            // 并明确将项目根目录设为粘贴目标。
            if ((event.target as HTMLElement).closest('[role="treeitem"]')) return;
            treeRef.current?.deselectAll();
            setSelectedPath(rootPath);
            setSelectedDir(rootPath);
        }} onDragOver={e => handleDragOver(e)} onDrop={e => handleDrop(e)}
            onPaste={event => {
                if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
                event.preventDefault(); event.stopPropagation();
                if (isSnapshot) return;
                const focused = treeRef.current?.focusedNode;
                const directory = selectedDir ?? (focused ? (focused.isLeaf ? parent(focused.data.id) : focused.data.id) : rootPath);
                void paste(directory, Array.from(event.clipboardData.files), event.clipboardData.getData("text/plain"));
            }}
            onKeyDown={event => {
                if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
                const focused = treeRef.current?.focusedNode;
                const path = focused?.data.id ?? selectedPath ?? rootPath;
                const key = event.key.toLowerCase();
                if (isSnapshot && (event.key === "F2" || event.key === "Delete" || ((event.ctrlKey || event.metaKey) && ["x", "v", "z", "d"].includes(key)))) {
                    event.preventDefault(); event.stopPropagation(); return;
                }
                if ((event.ctrlKey || event.metaKey) && !event.altKey && key === "z") {
                    event.preventDefault(); event.stopPropagation();
                    void runOperation(() => fileOperationHistory.replay(event.shiftKey));
                    return;
                }
                if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === "d") {
                    event.preventDefault(); event.stopPropagation(); compareSelection(); return;
                }
                if (multiple && event.key === "F2") {
                    event.preventDefault(); event.stopPropagation(); return;
                }
                if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && ["c", "x", "v"].includes(key)) {
                    // 让原生粘贴事件提供剪贴板图片字节。
                    if (key === "v") { event.stopPropagation(); return; }
                    event.preventDefault(); event.stopPropagation();
                    void copy(path, key === "x");
                    return;
                }
                if (event.key === "F2") {
                    event.preventDefault(); event.stopPropagation(); beginRename(path); return;
                }
                if (event.key === "Delete" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
                    event.preventDefault(); event.stopPropagation(); void remove(path); return;
                }
                const row = (event.target as HTMLElement).closest('[role="treeitem"]');
                const target = row?.querySelector<HTMLElement>('[data-tree-path]') ?? event.currentTarget;
                openContextMenuFromKeyboard(event, target);
            }}>
            {renamePath && <CreateNameDialog
                key={`rename:${renamePath}`}
                title="重命名" description={`位置：${renamePath}`} label="新名称"
                initialName={renamePath.split(/[/\\]/).pop()}
                selectBasename={treeRef.current?.get(renamePath)?.isLeaf === true}
                validate={validateEntryName}
                onCreate={async name => {
                    if (await movePhysicalEntry(renamePath, parent(renamePath), name)) {
                        setError("文件已重命名，正在重试索引更新");
                    }
                    setSelectedPath(null);
                    setSelectedDir(parent(renamePath));
                }}
                onClose={() => setRenamePath(null)}
            />}
            {isCreating && targetDir && (
                <CreateNameDialog
                    key={`${rootPath}:${targetDir}:${isCreating}`}
                    title={isCreating === "file" ? "新建文件" : "新建文件夹"}
                    description={`位置：${targetDir}`}
                    label={isCreating === "file" ? "文件名称" : "文件夹名称"}
                    validate={validateEntryName}
                    onCreate={handleCreate}
                    onAfterCreate={() => {
                        const created = createdFile.current;
                        if (!created) return;
                        createdFile.current = null;
                        useWorkspaceStore.setState({ editorJump: { path: created.path, pane: created.pane, line: 1, from: 0, to: 0 } });
                    }}
                    onClose={() => setIsCreating(null)}
                />
            )}

            {conflictState && (
                <Dialog.Root open onOpenChange={open => { if (!open) conflictState.reject(); }}>
                    <DialogShell purpose="confirmation">
                        <header className="flex items-center gap-3 px-5 pt-5">
                            <span className="delete-confirm-icon"><AlertTriangle size={20} className="text-amber-400" /></span>
                            <Dialog.Title className="flex-1 font-medium text-base">
                                {conflictState.type === "DIR" ? "目录已存在" : "文件已存在"}
                            </Dialog.Title>
                            <Dialog.Close className="rounded p-1 text-gray-400 hover:bg-white/10"><X size={16} /></Dialog.Close>
                        </header>
                        <div className="px-5 py-4">
                            <Dialog.Description className="text-xs leading-6 text-gray-400">
                                目标位置已存在同名{conflictState.type === "DIR" ? "目录" : "文件"}：
                            </Dialog.Description>
                            <p className="mt-2 break-all text-sm font-mono bg-ide-panel-bg p-2 rounded border border-ide-panel-border">
                                {conflictState.path}
                            </p>
                            <p className="mt-3 text-xs text-gray-400">
                                {conflictState.type === "DIR"
                                    ? "是否合并这两个目录的内容？"
                                    : "是否覆盖此文件？"}
                            </p>
                        </div>
                        <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-5 py-3">
                            <Dialog.Close className="rounded border border-ide-panel-border px-4 py-1.5 hover:bg-white/10 text-sm">取消</Dialog.Close>
                            {conflictState.type === "DIR" ? (
                                <button className="rounded bg-ide-accent px-4 py-1.5 text-white text-sm" onClick={() => conflictState.resolve({ ...conflictState.opts, mergeFolders: true })}>合并目录</button>
                            ) : (
                                <>
                                    <button className="rounded border border-ide-panel-border px-4 py-1.5 hover:bg-white/10 text-sm" onClick={() => conflictState.resolve({ ...conflictState.opts, skipPaths: [...(conflictState.opts.skipPaths || []), conflictState.path] })}>跳过</button>
                                    <button className="rounded border border-ide-panel-border px-4 py-1.5 hover:bg-white/10 text-sm" onClick={() => conflictState.resolve({ ...conflictState.opts, skipAll: true })}>全部跳过</button>
                                    <button className="rounded bg-ide-accent px-4 py-1.5 text-white text-sm" onClick={() => conflictState.resolve({ ...conflictState.opts, overwritePaths: [...(conflictState.opts.overwritePaths || []), conflictState.path] })}>覆盖</button>
                                    <button className="rounded bg-ide-accent px-4 py-1.5 text-white text-sm" onClick={() => conflictState.resolve({ ...conflictState.opts, overwriteAll: true })}>全部覆盖</button>
                                </>
                            )}
                        </footer>
                    </DialogShell>
                </Dialog.Root>
            )}

            {convertingPath && <div className="flex items-center gap-2 p-2 text-xs text-gray-400" role="status"><span className="flex-1 truncate">正在转换：{convertingPath.split(/[\\/]/).pop()}</span><button type="button" className="rounded p-1 text-gray-300 hover:bg-white/10" title="取消转码" aria-label="取消转码" onClick={() => void cancelConvertMkvToMp4()}><Square size={13} fill="currentColor" /></button></div>}
            {ocrProgress && <div className="flex items-center gap-2 p-2 text-xs text-gray-400" role="status"><span className="flex-1 truncate">{ocrProgress}</span><button type="button" className="rounded p-1 text-gray-300 hover:bg-white/10" title="取消识别" aria-label="取消识别" onClick={() => { ocrController.current?.abort(); setOcrProgress("正在取消识别..."); }}><Square size={13} fill="currentColor" /></button></div>}
            {error && <div role="alert" className="p-2 text-xs text-red-400 break-words">{error}</div>}
            {locateNotice && <div className="flex items-start gap-2 border-b border-ide-panel-border p-2 text-xs text-gray-300">
                <div className="min-w-0 flex-1">
                    <div role="status" className="break-words">{locateNotice.message}</div>
                    <button type="button" className="mt-1 inline-flex items-center gap-1 text-sky-300 hover:text-white"
                        title={locateNotice.path} onClick={() => {
                            void invoke("write_text_clipboard", { text: locateNotice.path })
                                .then(() => setLocateNotice(current => current === locateNotice ? { ...current, message: "已复制路径。" } : current))
                                .catch(error => setError(String(error)));
                        }}><Copy size={12} />复制路径</button>
                </div>
                <button type="button" aria-label="关闭定位提示" className="hover:text-white"
                    onClick={() => setLocateNotice(null)}><X size={14} /></button>
            </div>}
            <div ref={containerRef} className="relative flex-1 w-full p-1 overflow-hidden">
                {speedSearch.searchBox}
                {fileTreeData && fileTreeData.length > 0 ? (
                    height > 0 && (
                        <PhysicalNodeContext.Provider value={({ node, style }) => withContextMenu(node.data.id, !node.isLeaf,
                                <div
                                    style={style}
                                    className={`flex items-center gap-1 px-1 text-sm cursor-default rounded-sm ${
                                        !node.isLeaf && dragOverPath === node.data.id ? "bg-sky-500/30 ring-1 ring-inset ring-sky-400/70" : node.isSelected ? "bg-ide-selection text-white" : "hover:bg-ide-tree-hover"
                                    }`}
                                    tabIndex={-1}
                                    data-tree-path={node.data.id}
                                    data-link-file={node.isLeaf ? node.data.id : undefined}
                                    data-link-directory={!node.isLeaf && !node.data.missing ? node.id : undefined}
                                    ref={element => {
                                        if (element && !node.isLeaf && !node.data.missing) registerLinkDirectoryTarget(element, () => node.open());
                                    }}
                                    onKeyDown={openContextMenuFromKeyboard}
                                    onContextMenu={() => { if (!node.isSelected) node.select(); }}
                                    onClick={event => {
                                        selectTreeNode(event, node);
                                        setSelectedPath(node.data.id);
                                        setSelectedDir(node.isLeaf ? parent(node.data.id) : node.data.id);
                                    }}
                                    onDoubleClick={event => activateTreeFile(event, node)}
                                    draggable
                                    onDragStart={(e) => handleDragStart(e, node)}
                                    onDragOver={(e) => handleDragOver(e, node)}
                                    onDrop={(e) => handleDrop(e, node)}
                                    onDragLeave={e => { if (e.currentTarget === e.target) setDragOverPath(null); }}
                                    onDragEnd={() => { draggedPhysicalRef.current = null; setDragOverPath(null); }}
                                >
                  <span className="w-4 flex justify-center">
                    {!node.isLeaf && (
                        node.isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />
                    )}
                  </span>

                                    <FileIcon name={node.data.name} directory={!node.isLeaf} open={node.isOpen} />

                                    <span className="truncate tree-entry-name" data-status={status(node.data.id)} title={status(node.data.id) ? statusLabels[status(node.data.id)!] : undefined}>{speedSearch.highlight(node.data.name)}</span>
                                </div>
                            )}>
                        <Tree
                            {...speedSearch.treeSearchProps}
                            onActivate={node => void handleNodeClick(node)}
                            ref={treeRef}
                            key={rootPath}
                            data={fileTreeData}
                            {...treeOpenState}
                            disableDrag
                            disableMultiSelection={false}
                            onSelect={nodes => {
                                setSelection(nodes.map(node => ({ path: node.data.id, file: node.isLeaf })));
                                setSearchScopePath(nodes.length === 1 && !nodes[0].isLeaf ? nodes[0].data.id : null);
                            }}
                            openByDefault={false}
                            width={width}
                            height={height}
                            indent={16}
                            rowHeight={24}
                            padding={4}
                        >
                            {PhysicalTreeNode}
                        </Tree>
                        </PhysicalNodeContext.Provider>
                    )
                ) : (
                    <div className="p-4 text-xs text-gray-500 text-center">目录为空</div>
                )}
            </div>
        </div>
    )}</>;
});

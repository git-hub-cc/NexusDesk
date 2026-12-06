import type { TreeApi, NodeApi } from "react-arborist";
import { findLogicalFile, isVisibleLogicalEntry, type FileTreeEntry, type HiddenLogicalFiles } from "@/utils/fileTree";
import { displayPath, isWithinPath, pathKey } from "@/utils/paths";
import { openWorkspaceFile } from "@/utils/workspaceFile";
import { canPreview, canReadAsText } from "@/utils/assets";
import { FileIcon } from "./FileIcon";
import { currentFileDrag, fileDragKind, fileDropHighlight, graphDragEntries, readFileDrag, startFileDrag, useFileDropTarget } from "./fileDrag";
import { selectTreeNode, activateTreeFile } from "./treeInteraction";
import { useTreeSpeedSearch } from "./useTreeSpeedSearch";
import { useTreeOpenState } from "./useTreeOpenState";
import { registerLinkDirectoryTarget } from "@/utils/linkDirectoryTarget";
import * as ContextMenu from "@/utils/nativeMenu";
import { useDeleteConfirmation } from "./useDeleteConfirmation";
import { openContextMenuFromKeyboard } from "@/utils/contextMenu";
import { CreateNameDialog } from "./CreateNameDialog";
import { RenameFileDialog } from "./RenameFileDialog";
import React, { useCallback, useEffect, useState, useRef } from "react";
import { Tree, type NodeRendererProps } from "react-arborist";
import { ChevronRight, ChevronDown, File, Link2, Unlink } from "lucide-react";
import { useElementSize } from "@/hooks/useElementSize";
import { useWorkspaceStore, flushPendingWrites } from "@/stores/workspaceStore";
import { fsApi } from "@/utils/api";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { isRemotePath } from "@/utils/remote";
import { openCategoryTerminal } from "./categoryTerminal";
import { FileOperationHistory } from "@/utils/fileOperationHistory";

const LogicalNodeContext = React.createContext<((props: NodeRendererProps<FileTreeEntry>) => React.ReactElement) | null>(null);
function LogicalTreeNode(props: NodeRendererProps<FileTreeEntry>) {
  return React.useContext(LogicalNodeContext)?.(props) ?? null;
}

const getIcon = (node: NodeApi<FileTreeEntry>) => node.data.missing ? <File size={14} className="shrink-0" aria-hidden="true" /> : <FileIcon name={node.data.name} directory={!node.isLeaf} open={node.isOpen} />;

export const LogicalTree = React.memo(function LogicalTree({ hiddenFiles, setHiddenFiles }: {
  hiddenFiles: HiddenLogicalFiles;
  setHiddenFiles: (files: HiddenLogicalFiles) => void;
}) {
  const [measureContainer, { width, height }] = useElementSize<HTMLDivElement>();
  const containerRef = useRef<HTMLDivElement>(null);
  const attachContainer = useCallback((element: HTMLDivElement | null) => {
    containerRef.current = element;
    measureContainer(element);
  }, [measureContainer]);
  const logicalTreeData = useWorkspaceStore(state => state.logicalTreeData);
  const fetchLogicalTree = useWorkspaceStore(state => state.fetchLogicalTree);
  const moveLogicalNode = useWorkspaceStore(state => state.moveLogicalNode);
  const createLogicalFolder = useWorkspaceStore(state => state.createLogicalFolder);
  const locateSignal = useWorkspaceStore(state => state.locateSignal);
  const setSidebarMode = useWorkspaceStore(state => state.setSidebarMode);
  const [isCreating, setIsCreating] = useState(false);
  const [rename, setRename] = useState<string | null>(null);
  const [renameFile, setRenameFile] = useState<string | null>(null);
  const [error, setError] = useState("");
  const dialogFromMenu = useRef(false);
  const busy = useRef(false);
  const renameHistory = useRef(new FileOperationHistory()).current;
  const treeRef = useRef<TreeApi<FileTreeEntry> | null>(null);
  const fileDrop = useFileDropTarget();
  const rootPath = useWorkspaceStore(state => state.rootPath);
  const speedSearch = useTreeSpeedSearch(treeRef, rootPath);
  const resetSpeedSearch = speedSearch.reset;
  const handledLocate = useRef<number | null>(null);
  const treeOpenState = useTreeOpenState(treeRef, rootPath, "logical", logicalTreeData);
  const { confirmDelete, confirmationDialog } = useDeleteConfirmation(rootPath);
  
  useEffect(() => {
    renameHistory.selectProject(rootPath);
    setIsCreating(false); setRename(null); setRenameFile(null); setError("");
  }, [rootPath, renameHistory]);
  
  useEffect(() => {
    let active = true;
    if (!rootPath) return;
    void fsApi.getHiddenLogicalFiles().then(files => { if (active) setHiddenFiles(files); }).catch(cause => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [rootPath, logicalTreeData, setHiddenFiles]);

  useEffect(() => {
    fetchLogicalTree();
  }, [fetchLogicalTree]);

  useEffect(() => {
    if (locateSignal === 0 || !rootPath) {
      handledLocate.current = null;
      return;
    }
    const { focusedPane, activeLeftTabId, activeRightTabId, leftTabs, rightTabs, locateSidebarMode, locatePath } = useWorkspaceStore.getState();
    if (locateSidebarMode && locateSidebarMode !== "logical") return;
    if (locateSidebarMode === "logical" && handledLocate.current === locateSignal) return;
    const activeTabId = focusedPane === "left" ? activeLeftTabId : activeRightTabId;
    const tabs = focusedPane === "left" ? leftTabs : rightTabs;
    const activeTab = tabs.find(t => t.id === activeTabId);
    const targetPath = locateSidebarMode === "logical" ? locatePath : activeTab?.path;
    if (!targetPath) return;
    const targetId = findLogicalFile(logicalTreeData, targetPath, hiddenFiles);
    if (!targetId) return;
    if (locateSidebarMode === "logical") resetSpeedSearch();
    let timer: ReturnType<typeof setTimeout>;
    const trySelect = (remaining: number) => {
      const tree = treeRef.current;
      tree?.openParents(targetId);
      if (tree?.get(targetId)) {
        if (locateSidebarMode === "logical") handledLocate.current = locateSignal;
        tree.select(targetId);
      } else if (remaining > 0) {
        timer = setTimeout(() => trySelect(remaining - 1), 50);
      }
    };
    trySelect(20);
    return () => clearTimeout(timer);
  }, [locateSignal, logicalTreeData, hiddenFiles, resetSpeedSearch, rootPath]);

  const handleNodeClick = async (node: NodeApi<FileTreeEntry>, playMedia = false) => {
    if (node.data.missing) return;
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
          await openWorkspaceFile(path, { title: node.data.name, playMedia });
        }
      } catch (error) {
        setError(`打开文件失败：${String(error)}`);
      }
    }
  };

  const categoryFor = (node: NodeApi<FileTreeEntry>) => logicalTreeData.find(entry => node.id.startsWith(`${entry.id}:`))?.name;
  const dragEntry = (node: NodeApi<FileTreeEntry>) => ({
    path: node.data.id,
    file: node.isLeaf,
    category: categoryFor(node),
  });
  const canDrag = (node: NodeApi<FileTreeEntry>) => !node.data.missing && !node.data.id.startsWith("logical_");

  const handleDragStart = (event: React.DragEvent, node: NodeApi<FileTreeEntry>) => {
    if (!canDrag(node)) { event.preventDefault(); return; }
    const selected = node.isSelected ? treeRef.current?.selectedNodes ?? [] : [];
    startFileDrag(event, "logical", dragEntry(node), selected.filter(canDrag).map(dragEntry));
  };

  const handleDragOver = (event: React.DragEvent, isCategory: boolean, category?: string) => {
    const kind = fileDragKind(event.dataTransfer);
    if (!kind || !category) return;
    const drag = currentFileDrag(event.dataTransfer);
    const logical = drag?.source === "logical";
    const alreadyHere = logical && drag.entries.every(entry => entry.category === category);
    if (!isCategory) {
      fileDrop.over(event, logical && drag.entries[0].category === category ? "move" : "none");
    } else {
      fileDrop.over(event, logical ? "move" : "link", alreadyHere ? null : category);
    }
  };

  const handleDrop = (event: React.DragEvent, isCategory: boolean, category?: string) => {
    const kind = fileDragKind(event.dataTransfer);
    if (!kind || !category) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isCategory) return;

    const drag = currentFileDrag(event.dataTransfer);
    const existing = new Set(drag?.source === "logical"
      ? drag.entries.filter(entry => entry.category === category).map(entry => pathKey(entry.path))
      : []);
    const paths = readFileDrag(event.dataTransfer).filter(path => !existing.has(pathKey(path)));
    if (!paths.length) return;

    void (async () => {
      const numericNames = kind === "physical" ? paths.filter(path => /\p{N}/u.test(path.split(/[\\/]/).pop()?.[0] ?? "")) : [];
      if (numericNames.length && !await confirmDelete({
        title: "名称以数字开头",
        description: "这些文件或目录的名称以数字开头。后续新增、删除或调整内容时，可能需要批量重命名才能保持顺序。仍要移入该逻辑分区吗？",
        paths: numericNames,
        confirmLabel: "仍然移动",
      })) return;
      if (useWorkspaceStore.getState().rootPath === rootPath) {
        await moveLogicalNode(paths, category, graphDragEntries(drag));
      }
    })();
  };

  const run = async (action: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true; setError("");
    try { await action(); } catch (cause) { setError(String(cause)); }
    finally { busy.current = false; }
  };

  const pasteLinks = (category: string) => run(async () => {
    const { paths } = await fsApi.readFileClipboard();
    if (useWorkspaceStore.getState().rootPath !== rootPath) return;
    if (!paths.length) throw new Error("剪贴板中没有文件或目录。");
    await flushPendingWrites();
    if (useWorkspaceStore.getState().rootPath !== rootPath) return;
    await fsApi.linkLogicalFiles(category, [...new Map(paths.map(path => [pathKey(path), path])).values()]);
    if (useWorkspaceStore.getState().rootPath !== rootPath) return;
    setHiddenFiles(await fsApi.getHiddenLogicalFiles());
    await fetchLogicalTree();
    const target = logicalTreeData.find(entry => entry.name === category);
    if (target) treeRef.current?.get(target.id)?.open();
  });

  const renameCategory = async (from: string, to: string) => {
    if (from === to) return;
    if (busy.current) throw new Error("请等待当前操作完成");
    busy.current = true;
    setError("");
    const apply = async (source: string, target: string, restoreFrontmatterIds?: number[]) => {
      if (useWorkspaceStore.getState().rootPath !== rootPath) throw new Error("工作区已切换");
      const frontmatterIds = await fsApi.editLogicalFolder(source, target, false, restoreFrontmatterIds);
      await fetchLogicalTree();
      return frontmatterIds;
    };
    try {
      let undoIds = await apply(from, to);
      let redoIds: number[] = [];
      if (useWorkspaceStore.getState().rootPath === rootPath) {
        renameHistory.record({
          undo: async () => { redoIds = await apply(to, from, undoIds); },
          redo: async () => { undoIds = await apply(from, to, redoIds); },
        });
      }
    } finally {
      busy.current = false;
    }
  };

  const beginRename = (name: string) => {
    containerRef.current?.focus();
    setRename(name);
  };

  const canRenameFile = (path: string, missing = false) => !!rootPath && !missing && !path.startsWith("android://") && !isRemotePath(path);
  const beginFileRename = (path: string) => {
    containerRef.current?.focus();
    setError("");
    setRenameFile(path);
  };

  const replayRename = (redo = false) => {
    containerRef.current?.focus();
    void run(() => renameHistory.replay(redo));
  };

  const deleteCategory = async (name: string) => {
    if (useWorkspaceStore.getState().rootPath !== rootPath) return;
    await fsApi.editLogicalFolder(name, null);
    if (useWorkspaceStore.getState().rootPath !== rootPath) return;
    renameHistory.clear();
    await fetchLogicalTree();
  };

  const menu = (name: string | null, child: React.ReactElement, filePath?: string, directory = false, missing = false, pasteCategory = name) => (
    <ContextMenu.Root key={name ?? "root"}>
      <ContextMenu.Trigger asChild disabled={!rootPath} onContextMenu={event => {
        event.stopPropagation();
        if (!rootPath) event.preventDefault();
      }}>{child}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="ide-menu w-52 text-xs" collisionPadding={8} aria-label="逻辑分类操作"
          onCloseAutoFocus={event => { if (dialogFromMenu.current) { event.preventDefault(); dialogFromMenu.current = false; } }}>
          {!filePath && <ContextMenu.Item className="ide-menu-item" disabled={!rootPath} onSelect={() => { dialogFromMenu.current = true; setIsCreating(true); }}>新建分类...</ContextMenu.Item>}
          {!filePath && <ContextMenu.Item className="ide-menu-item" disabled={!renameHistory.canUndo} onSelect={() => { dialogFromMenu.current = true; replayRename(); }}>撤销重命名 <span className="ml-auto text-ide-text-muted">Ctrl+Z</span></ContextMenu.Item>}
          {filePath && <ContextMenu.Item className="ide-menu-item" disabled={missing || isRemotePath(filePath)} onSelect={() => void run(async () => {
            if (directory) await openPath(filePath);
            else await revealItemInDir(filePath);
          })}>打开所在目录</ContextMenu.Item>}
          {filePath && rootPath && !directory && isWithinPath(filePath, rootPath) && <ContextMenu.Item className="ide-menu-item" disabled={missing || isRemotePath(filePath)} onSelect={() => {
            setSidebarMode("physical");
            useWorkspaceStore.getState().triggerLocate(filePath);
          }}>定位当前文件（物理分区）</ContextMenu.Item>}
          {filePath && <ContextMenu.Item className="ide-menu-item" disabled={missing || isRemotePath(filePath)} onSelect={() => void run(async () => {
            await flushPendingWrites(); await fsApi.writeFileClipboard([filePath], false);
          })}>复制 <span className="ml-auto text-ide-text-muted">Ctrl+C</span></ContextMenu.Item>}
          {filePath && pasteCategory !== null && <ContextMenu.Item className="ide-menu-item" onSelect={() => void pasteLinks(pasteCategory)}>粘贴为关联 <span className="ml-auto text-ide-text-muted">Ctrl+V</span></ContextMenu.Item>}
          {filePath && !directory && <ContextMenu.Item className="ide-menu-item" disabled={!canRenameFile(filePath, missing)} onSelect={() => {
            dialogFromMenu.current = true;
            beginFileRename(filePath);
          }}>重命名... <span className="ml-auto text-ide-text-muted">F2</span></ContextMenu.Item>}
          {filePath && name !== null && <ContextMenu.Item className="ide-menu-item" onSelect={() => void run(async () => {
            dialogFromMenu.current = true;
            if (!await confirmDelete({ title: "取消关联", description: `仅移除该项在“${name}”中的关联，物理分区的文件及内容会保留。`, paths: [filePath], confirmLabel: "取消关联" })) return;
            await fsApi.removeLogicalFile(filePath, name);
            setHiddenFiles(await fsApi.getHiddenLogicalFiles());
            await fetchLogicalTree();
          })}>取消关联 <span className="ml-auto text-ide-text-muted">Delete</span></ContextMenu.Item>}
          {name !== null && !filePath && <>
            <ContextMenu.Item className="ide-menu-item" disabled={!rootPath || isRemotePath(rootPath)} onSelect={() => void run(async () => {
              if (!rootPath) return;
              await openCategoryTerminal(rootPath, name, "logical");
            })}>打开所在目录（终端）</ContextMenu.Item>
            <ContextMenu.Separator className="h-px my-1 bg-ide-panel-border" />
            <ContextMenu.Item className="ide-menu-item" onSelect={() => void pasteLinks(name)}>粘贴为关联 <span className="ml-auto text-ide-text-muted">Ctrl+V</span></ContextMenu.Item>
            <ContextMenu.Item className="ide-menu-item" onSelect={() => { dialogFromMenu.current = true; beginRename(name); }}>重命名... <span className="ml-auto text-ide-text-muted">F2</span></ContextMenu.Item>
            <ContextMenu.Item className="ide-menu-item" onSelect={() => void run(async () => {
              dialogFromMenu.current = true;
              if (!await confirmDelete({ title: "删除逻辑分类", description: "仅移除分类及文件关联，磁盘中的实际文件会保留。", paths: [name] })) return;
              await deleteCategory(name);
            })}>删除... <span className="ml-auto text-ide-text-muted">Delete</span></ContextMenu.Item>
          </>}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );

  return menu(null, (
    <div tabIndex={0} onKeyDown={event => {
      openContextMenuFromKeyboard(event);
      if (event.defaultPrevented || event.nativeEvent.isComposing || rename !== null || renameFile !== null || isCreating
        || (event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      if (rootPath && !event.altKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault(); event.stopPropagation();
        replayRename(event.shiftKey);
      }
    }} onKeyDownCapture={speedSearch.onKeyDownCapture}
      className="explorer-tree flex flex-col h-full">
      {confirmationDialog}
      {error && <p role="alert" className="px-2 py-1 text-xs text-ide-status-red">{error}</p>}
      {rootPath && renameFile && <RenameFileDialog key={`${rootPath}:${renameFile}`} root={rootPath} path={renameFile}
        history={renameHistory} busy={busy} onClose={() => setRenameFile(null)}
        onIndexPending={() => setError("文件已重命名，正在重试索引更新")} />}
      {rename !== null && rootPath && <CreateNameDialog
        key={`${rootPath}:${rename}`}
        title="重命名"
        description="修改分类名称，保留其文件关联。"
        label="分类名称" initialName={rename}
        validate={name => logicalTreeData.some(node => node.name !== rename && node.name.toLocaleLowerCase() === name.toLocaleLowerCase()) ? "该分类已存在。" : undefined}
        onCreate={name => renameCategory(rename, name)}
        onClose={() => setRename(null)}
      />}

      {isCreating && rootPath && (
        <CreateNameDialog
          key={rootPath}
          title="新建逻辑分类"
          description="在当前项目中创建逻辑分类。"
          label="分类名称"
          validate={name => logicalTreeData.some(node => node.name.toLocaleLowerCase() === name.toLocaleLowerCase()) ? "该分类已存在，请使用其他名称。" : undefined}
          onCreate={createLogicalFolder}
          onClose={() => setIsCreating(false)}
        />
      )}

      <div ref={attachContainer} tabIndex={0} onKeyDown={event => {
        openContextMenuFromKeyboard(event);
        if (event.defaultPrevented || event.nativeEvent.isComposing || renameFile !== null
          || (event.target as HTMLElement).closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
        if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "Delete" || event.key === "F2")) {
          const selected = treeRef.current?.selectedNodes ?? [];
          if (selected.length === 1) {
            const node = selected[0];
            const category = logicalTreeData.find(entry => node.id.startsWith(`${entry.id}:`));
            const isCategory = node.level === 0;
            const isDirectFile = !isCategory && category && node.parent?.id === category.id;
            if (event.key === "F2" && isCategory) {
              event.preventDefault(); event.stopPropagation(); beginRename(node.data.name);
            } else if (event.key === "F2" && node.isLeaf && canRenameFile(node.data.id, node.data.missing)) {
              event.preventDefault(); event.stopPropagation(); beginFileRename(node.data.id);
            } else if (event.key === "Delete" && (isCategory || isDirectFile)) {
              event.preventDefault(); event.stopPropagation();
              if (isCategory) {
                void run(async () => {
                  if (!await confirmDelete({ title: "删除逻辑分类", description: "仅移除分类及文件关联，磁盘中的实际文件会保留。", paths: [node.data.name] })) return;
                  await deleteCategory(node.data.name);
                });
              } else if (category && !node.data.missing) {
                void run(async () => {
                  if (!await confirmDelete({ title: "取消关联", description: `仅移除该项在“${category.name}”中的关联，物理分区的文件及内容会保留。`, paths: [node.data.id], confirmLabel: "取消关联" })) return;
                  await fsApi.removeLogicalFile(node.data.id, category.name);
                  setHiddenFiles(await fsApi.getHiddenLogicalFiles());
                  await fetchLogicalTree();
                });
              }
            }
          }
        }
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "c") {
          const paths = (treeRef.current?.selectedNodes ?? []).filter((node: NodeApi<FileTreeEntry>) => !node.data.missing && !node.data.id.startsWith("logical_") && !isRemotePath(node.data.id)).map((node: NodeApi<FileTreeEntry>) => node.data.id);
          if (paths.length) { event.preventDefault(); event.stopPropagation(); void run(async () => { await flushPendingWrites(); await fsApi.writeFileClipboard(paths, false); }); }
        }
        if (rootPath && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "v") {
          const node = treeRef.current?.focusedNode;
          const category = node && logicalTreeData.find(entry => node.id === entry.id || node.id.startsWith(`${entry.id}:`));
          if (category) { event.preventDefault(); event.stopPropagation(); void pasteLinks(category.name); }
        }
      }} className="relative flex-1 w-full p-1 overflow-hidden" onDragLeave={fileDrop.leave}>
        {speedSearch.searchBox}
        {height > 0 && logicalTreeData && logicalTreeData.length > 0 ? (
          <LogicalNodeContext.Provider value={({ node, style }) => {
            const isCategory = node.level === 0;
            const category = logicalTreeData.find(entry => node.id.startsWith(`${entry.id}:`));
            const dropCategory = isCategory ? node.data.name : category?.name;
            const isDirectChild = !isCategory && category && node.parent?.id === category.id;
            const isLinkedDirectory = isDirectChild && !node.isLeaf;
            const showLinkBadge = isLinkedDirectory || (isDirectChild && node.data.missing);
            const LinkIcon = node.data.missing ? Unlink : Link2;
            const pathTitle = displayPath(node.data.id);
            const title = node.data.missing ? `文件或目录不存在 · 关联已保留，可取消关联\n${pathTitle}`
              : isLinkedDirectory ? `关联目录 · 可取消关联\n${pathTitle}` : pathTitle;
            const row = (
              <div
                style={style}
                aria-disabled={node.data.missing || undefined}
                title={isCategory ? undefined : title}
                tabIndex={-1}
                onKeyDown={openContextMenuFromKeyboard}
                onContextMenu={() => node.select()}
                className={`flex h-full items-center gap-1 px-1 text-sm cursor-default rounded-sm ${node.data.missing ? "text-ide-text-muted opacity-60" : ""} ${isCategory && fileDrop.target === node.data.name ? fileDropHighlight : node.isSelected ? "bg-ide-selection" : "hover:bg-ide-tree-hover"}`}
                onClick={event => selectTreeNode(event, node)}
                onDoubleClick={event => activateTreeFile(event, node, () => void handleNodeClick(node, true))}
                draggable={canDrag(node)}
                data-link-file={node.isLeaf && !node.data.missing ? node.data.id : undefined}
                data-link-directory={!node.isLeaf && !node.data.missing ? node.id : undefined}
                ref={element => {
                  if (element && !node.isLeaf && !node.data.missing) registerLinkDirectoryTarget(element, () => node.open());
                }}
                onDragStart={e => handleDragStart(e, node)}
                onDragOver={e => handleDragOver(e, isCategory, dropCategory)}
                onDrop={e => handleDrop(e, isCategory, dropCategory)}
              >
                <span className="w-4 flex justify-center">{!node.isLeaf && (node.isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}</span>
                {showLinkBadge ? (
                  <span className="relative inline-flex h-[18px] w-[18px] shrink-0 items-start" aria-hidden="true">
                    {getIcon(node)}
                    <LinkIcon size={10} strokeWidth={2.5} className={`absolute bottom-0 right-0 ${node.data.missing ? "text-ide-text-muted" : "text-ide-accent"}`} />
                  </span>
                ) : getIcon(node)}<span className="truncate ml-1">{speedSearch.highlight(node.data.name)}</span>
              </div>
            );
            if (isCategory) return menu(node.data.name, row);
            return menu(isDirectChild ? category.name : null, row, node.data.id, !node.isLeaf, node.data.missing, category?.name ?? null);
          }}>
          <Tree
            {...speedSearch.treeSearchProps}
            ref={treeRef}
            onSelect={nodes => {
              const directories = nodes.filter(node => !node.isLeaf && !node.data.missing);
              useWorkspaceStore.getState().setPartitionSearchPaths(directories.length ? directories.flatMap(node => node.data.id.startsWith("logical_") ? (node.data.children ?? []).filter((entry: FileTreeEntry) => !entry.missing).map((entry: FileTreeEntry) => entry.id) : [node.data.id]) : null);
            }}
            onActivate={node => void handleNodeClick(node)}
            idAccessor="treeId"
            data={logicalTreeData.map(category => {
              const visible = (entry: FileTreeEntry) => isVisibleLogicalEntry(entry, category, hiddenFiles);
              const decorate = (entry: FileTreeEntry): FileTreeEntry => ({ ...entry, treeId: `${category.id}:${entry.id}`, children: entry.children?.filter(visible).map(decorate) });
              return { ...category, treeId: category.id, children: category.children?.filter(visible).map(decorate) };
            })}
            key={rootPath}
            {...treeOpenState}
            openByDefault={false}
            width={width}
            height={height}
            indent={16}
            rowHeight={24}
            padding={4}
            disableDrag
          >
            {LogicalTreeNode}
          </Tree>
          </LogicalNodeContext.Provider>
        ) : (
          <div className="p-4 text-xs text-ide-text-muted text-center">暂无逻辑分类。</div>
        )}
      </div>
    </div>
  ));
});

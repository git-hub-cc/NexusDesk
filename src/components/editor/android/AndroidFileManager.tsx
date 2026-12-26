import { createContext, useContext, useCallback, useEffect, useEffectEvent, useRef, useState, type DragEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, ChevronRight, Copy, FolderPlus, Minus, RefreshCw } from "lucide-react";
import { Tree, type NodeRendererProps } from "react-arborist";
import { treeDndManager } from "@/features/files/utils/treeDndManager";
import { FileIcon } from "@/components/explorer/FileIcon";
import { fileDragKind, fileDropHighlight, readFileDrag, startAndroidFileDrag, useFileDropTarget } from "@/components/explorer/fileDrag";
import { CreateNameDialog, validateEntryName } from "@/components/explorer/CreateNameDialog";
import { activateTreeFile, selectTreeNode } from "@/components/explorer/treeInteraction";
import { useDeleteConfirmation } from "@/components/explorer/useDeleteConfirmation";
import { isAudio, isImage, isVideo } from "@/utils/assets";
import { useElementSize } from "@/hooks/useElementSize";
import { flushPendingWrites, useWorkspaceStore } from "@/stores/workspaceStore";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import * as ContextMenu from "@/utils/nativeMenu";
import { ANDROID_FILE_TYPE, copyAndroidFiles, parseAndroidFiles, pasteToAndroid, topLevelAndroidPaths, uploadLocalFiles } from "@/features/android/utils/androidTransfer";

type Entry = { name: string; path: string; is_dir: boolean };
type FileNode = Entry & { children?: FileNode[] };
type FileTreeActions = {
  disabled: boolean; serial: string; dropTarget: string | null;
  copy: (entries?: Entry[]) => void; paste: (directory?: string) => void;
  rename: (entry: Entry) => void;
  remove: (entries?: Entry[]) => void;
  dragOver: (event: DragEvent, directory: string) => void;
  drop: (event: DragEvent, directory: string) => void;
  reportDragError: (error: string) => void;
};
const FileTreeContext = createContext<FileTreeActions>(null!);
const parentDirectory = (path: string) => path.replace(/\/[^/]+\/?$/, "") || "/";
const renamedSummary = (names: string[]) => names.length ? `，超长文件名已缩短为 ${names.join("、")}` : "";

// 选中状态变化时保持行挂载，确保两次点击到达同一元素。
function AndroidFileNode({ node, style, dragHandle }: NodeRendererProps<FileNode>) {
  const { disabled, serial, dropTarget, copy, paste, remove, rename, dragOver, drop, reportDragError } = useContext(FileTreeContext);
  const directory = node.data.is_dir ? node.id : parentDirectory(node.id);
  const selectedEntries = () => node.isSelected ? node.tree.selectedNodes.map(entry => entry.data) : [node.data];
  return <ContextMenu.Root><ContextMenu.Trigger asChild><div ref={dragHandle} style={style} title={node.id}
    draggable={!disabled} onDragStart={event => {
      startAndroidFileDrag(event, serial, node.id, selectedEntries().map(entry => ({ path: entry.path, file: !entry.is_dir })), reportDragError);
      if (!node.isSelected) node.select();
    }} onDragOver={event => dragOver(event, directory)} onDrop={event => drop(event, directory)}
    onContextMenu={event => { event.stopPropagation(); if (!node.isSelected) node.select(); }}
    onClick={event => { if (!disabled) selectTreeNode(event, node); }}
    onDoubleClick={event => { if (!disabled) activateTreeFile(event, node); }}
    className={`flex h-full cursor-default items-center gap-1 px-2 ${node.data.is_dir && dropTarget === directory ? fileDropHighlight : node.isSelected ? "bg-ide-selection text-ide-text-on-accent" : "hover:bg-ide-tree-hover"}`}>
    {node.data.is_dir ? <button className="ide-compact-icon-button" aria-label={node.isOpen ? "折叠目录" : "展开目录"} aria-expanded={node.isOpen} disabled={disabled} onClick={event => {
      event.stopPropagation();
      event.currentTarget.closest<HTMLElement>('[role="tree"]')?.focus();
      node.select(); node.toggle();
    }}><ChevronRight size={14} className={node.isOpen ? "rotate-90" : ""} /></button> : <span className="w-6 shrink-0" />}<FileIcon name={node.data.name} directory={node.data.is_dir} open={node.isOpen} /><span className="truncate">{node.data.name}</span>
  </div></ContextMenu.Trigger><ContextMenu.Portal><ContextMenu.Content className="ide-menu w-48 text-ui-sm/4">
    <ContextMenu.Item className="ide-menu-item" disabled={disabled} onSelect={() => copy(selectedEntries())}>复制 <span className="ml-auto text-ide-text-muted">Ctrl+C</span></ContextMenu.Item>
    <ContextMenu.Item className="ide-menu-item" disabled={disabled} onSelect={() => paste(directory)}>粘贴 <span className="ml-auto text-ide-text-muted">Ctrl+V</span></ContextMenu.Item>
    <ContextMenu.Item className="ide-menu-item" disabled={disabled || selectedEntries().length !== 1} onSelect={() => rename(selectedEntries()[0])}>重命名 <span className="ml-auto text-ide-text-muted">F2</span></ContextMenu.Item>
    <ContextMenu.Item className="ide-menu-item" disabled={disabled} onSelect={() => remove(selectedEntries())}>删除 <span className="ml-auto text-ide-text-muted">Delete</span></ContextMenu.Item>
  </ContextMenu.Content></ContextMenu.Portal></ContextMenu.Root>;
}

export function AndroidFileManager({ serial, visible, onMinimize }: { serial: string; visible: boolean; onMinimize: () => void }) {
  const [path, setPath] = useState("/sdcard");
  const [input, setInput] = useState(path);
  const [directories, setDirectories] = useState<Record<string, Entry[]>>({});
  const [selection, setSelection] = useState<Entry[]>([]);
  const [newFiles, setNewFiles] = useState<Entry[]>([]);
  const fileDrop = useFileDropTarget();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [browseRevision, setBrowseRevision] = useState(0);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Entry | null>(null);
  const [container, size] = useElementSize<HTMLDivElement>();
  const listRef = useRef<HTMLDivElement>(null);
  const attachList = useCallback((element: HTMLDivElement | null) => {
    listRef.current = element;
    container(element);
  }, [container]);
  const generation = useRef(0);
  const directoryRequests = useRef(new Map<string, Promise<void>>()).current;
  const alive = useRef(true);
  const operationBusy = useRef(false);
  const { confirmDelete, confirmationDialog } = useDeleteConfirmation(serial, () => listRef.current);

  const readDirectory = useCallback((target: string, apply: (entries: Entry[]) => void): Promise<void> => {
    const pending = directoryRequests.get(target);
    if (pending) return pending;
    const isCurrent = () => alive.current && directoryRequests.get(target) === request;
    const request = invoke<Entry[]>("mirror_list_files", { serial, path: target })
      .then(entries => {
        if (isCurrent()) apply(entries);
      }, reason => {
        if (isCurrent()) throw reason;
      })
      .finally(() => { if (isCurrent()) directoryRequests.delete(target); });
    directoryRequests.set(target, request);
    return request;
  }, [directoryRequests, serial]);

  const browse = useCallback(async (target: string) => {
    const request = ++generation.current;
    directoryRequests.clear();
    setLoading(true); setError(""); setRefreshError("");
    try {
      await readDirectory(target, entries => {
        setPath(target); setInput(target); setDirectories({ [target]: entries }); setSelection([]); setNewFiles([]);
        setBrowseRevision(request);
      });
    } catch (reason) { if (alive.current && request === generation.current) setError(String(reason)); }
    finally { if (alive.current && request === generation.current) setLoading(false); }
  }, [directoryRequests, readDirectory]);
  useEffect(() => {
    alive.current = true;
    void browse("/sdcard");
    return () => { alive.current = false; directoryRequests.clear(); };
  }, [browse, directoryRequests]);

  const refresh = useEffectEvent(async () => {
    if (!visible || document.hidden || !alive.current || loading || operationBusy.current) return;
    const request = generation.current;
    const targets = Object.keys(directories);
    const results = await Promise.allSettled(targets.map(target => readDirectory(target, entries => {
      if (alive.current && generation.current === request) {
        const previousEntries = directories[target] ?? [];
        const previousPaths = new Set(previousEntries.map(entry => entry.path));
        const additions = entries.filter(entry => !entry.is_dir && !previousPaths.has(entry.path));
        if (additions.length) setNewFiles(previous => {
          const addedPaths = new Set(additions.map(entry => entry.path));
          return [...previous.filter(entry => !addedPaths.has(entry.path)), ...additions];
        });
        setDirectories(previous => ({ ...previous, [target]: entries }));
      }
    })));
    if (!alive.current || generation.current !== request) return;
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [`${targets[index]}：${String(result.reason)}`] : []);
    setRefreshError(failures.length ? `目录刷新失败：${failures.join("；")}` : "");
  });

  const refreshOnResume = useRef(false);
  useEffect(() => {
    if (!visible) {
      refreshOnResume.current = true;
    } else if (!loading && !busy && refreshOnResume.current) {
      refreshOnResume.current = false;
      if (directories[path] === undefined) {
        void browse(path);
      } else {
        void refresh();
      }
    }
  }, [browse, busy, directories, loading, path, visible]);

  useEffect(() => {
    if (!visible) return;
    const refreshIfVisible = () => void refresh();
    const timer = window.setInterval(refreshIfVisible, 5000);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [visible]);

  const loadDirectory = (target: string) => readDirectory(target, entries => {
    setDirectories(previous => ({ ...previous, [target]: entries }));
  });
  const expand = async (target: string) => {
    if (loading || directories[target]) return;
    try { await loadDirectory(target); }
    catch (reason) { if (alive.current) setError(String(reason)); }
  };
  const run = async (action: () => Promise<void>, options: { propagateError?: boolean } = {}) => {
    if (operationBusy.current) return;
    operationBusy.current = true;
    setBusy("处理中…"); setError(""); setRefreshError(""); setMessage("");
    try { await action(); } catch (reason) {
      if (alive.current) setError(String(reason));
      if (options.propagateError) throw reason;
    }
    finally { operationBusy.current = false; if (alive.current) setBusy(""); }
  };
  const selected = selection[0];
  const targetDirectory = selected ? (selected.is_dir ? selected.path : parentDirectory(selected.path)) : path;
  const refreshAfterMutation = async (directories: string[], invalidated: string[] = []) => {
    if (!alive.current) return;
    const affected = [...new Set(directories)];
    const invalidates = (directory: string) => invalidated.some(source => directory === source || directory.startsWith(source + "/"));
    for (const directory of directoryRequests.keys()) {
      if (affected.includes(directory) || invalidates(directory)) directoryRequests.delete(directory);
    }
    if (invalidated.length) {
      setSelection([]);
      setDirectories(previous => Object.fromEntries(Object.entries(previous).filter(([directory]) => !invalidates(directory))));
    }
    const results = await Promise.allSettled(affected.map(loadDirectory));
    const failures = results.flatMap((result, index) => result.status === "rejected" ? [`${affected[index]}：${String(result.reason)}`] : []);
    if (alive.current && failures.length) setRefreshError(`目录刷新失败，请手动刷新：${failures.join("；")}`);
  };
  const createFolderFromDialog = async (name: string) => {
    if (operationBusy.current) throw new Error("Operation in progress");
    operationBusy.current = true;
    setBusy("Processing..."); setError(""); setRefreshError(""); setMessage("");
    try {
      await invoke("mirror_create_folder", { serial, parent: path, name });
      await refreshAfterMutation([path]);
      if (alive.current) setMessage(`Created folder ${name}`);
    } finally {
      operationBusy.current = false;
      if (alive.current) setBusy("");
    }
  };
  const copy = (entries = selection) => { if (entries.length) void run(async () => {
    await copyAndroidFiles({ serial, paths: entries.map(entry => entry.path) });
    if (alive.current) setMessage(`已复制 ${entries.length} 个项目，可在本地文件树粘贴下载`);
  }); };
  const copyNewFiles = () => run(async () => {
    const entries = newFiles;
    if (!entries.length) return;
    await copyAndroidFiles({ serial, paths: entries.map(entry => entry.path) });
    if (alive.current) { setMessage(`已复制 ${entries.length} 个新增文件，可在左侧文件树粘贴下载`); setNewFiles([]); }
  });
  const paste = (directory = targetDirectory) => run(async () => {
    await flushPendingWrites();
    try {
      const { count, renamed } = await pasteToAndroid(serial, directory);
      if (alive.current) setMessage(`已传输 ${count} 个项目${renamedSummary(renamed)}`);
    } finally { await refreshAfterMutation([directory]); }
  });
  const remove = (entries = selection) => { if (entries.length) void run(async () => {
    const paths = topLevelAndroidPaths(entries.map(entry => entry.path));
    if (!await confirmDelete({ title: "删除手机文件", description: `即将永久删除选中的 ${paths.length} 个项目及其全部内容，无法撤销。`, paths, permanent: true })) return;
    try {
      await invoke("mirror_delete_files", { serial, paths });
      if (alive.current) setMessage(`已删除 ${paths.length} 个项目`);
    } finally {
      await refreshAfterMutation(paths.map(parentDirectory), paths);
    }
  }); };
  const rename = (entry: Entry, name: string) => run(async () => {
    await invoke("mirror_rename_file", { serial, path: entry.path, name });
    await refreshAfterMutation([parentDirectory(entry.path)]);
    if (alive.current) setMessage(`已重命名为 ${name}`);
  }, { propagateError: true });
  const dragOver = (event: DragEvent, directory: string) => {
    const android = event.dataTransfer.types.includes(ANDROID_FILE_TYPE);
    if (!android && !fileDragKind(event.dataTransfer)) return;
    fileDrop.over(event, disabled ? "none" : android ? "move" : "copy", disabled ? null : directory);
  };
  const drop = (event: DragEvent, directory: string) => {
    if (!event.dataTransfer.types.includes(ANDROID_FILE_TYPE) && !fileDragKind(event.dataTransfer)) return;
    event.preventDefault(); event.stopPropagation();
    if (disabled) return;
    void run(async () => {
      if (event.dataTransfer.types.includes(ANDROID_FILE_TYPE)) {
        const android = parseAndroidFiles(event.dataTransfer.getData(ANDROID_FILE_TYPE));
        if (!android) throw new Error("无效的安卓文件拖拽数据");
        if (android.serial !== serial) throw new Error("暂不支持在不同安卓设备间移动，请先下载到本地");
        if (android.paths.some(source => directory === source || directory.startsWith(source.replace(/\/+$/, "") + "/"))) {
          throw new Error("不能将目录移动到自身或子目录");
        }
        const paths = android.paths.filter(source => parentDirectory(source) !== directory);
        if (!paths.length) { setMessage("项目已在目标目录中"); return; }
        try {
          const count = await invoke<number>("mirror_move_files", { serial, paths, remoteDir: directory });
          if (alive.current) setMessage(count ? `已移动 ${count} 个项目` : "项目已在目标目录中");
        } finally {
          await refreshAfterMutation([directory, ...paths.map(parentDirectory)], paths);
        }
        return;
      }
      const { paths, invalidList } = readFileDrag(event.dataTransfer);
      if (invalidList) throw new Error("无效的文件拖拽数据");
      if (!paths.length) return;
      await flushPendingWrites();
      try {
        const { count, renamed } = await uploadLocalFiles(serial, paths, directory);
        if (alive.current) setMessage(`已上传 ${count} 个项目${renamedSummary(renamed)}`);
      }
      finally { await refreshAfterMutation([directory]); }
    });
  };
  const preview = (entry: Entry) => run(async () => {
    if (isAudio(entry.path) || isVideo(entry.path)) {
      const { rootPath, focusedPane } = useWorkspaceStore.getState();
      const request = generation.current;
      const requestId = crypto.randomUUID();
      setBusy(`正在复制 ${entry.name} 到本地缓存…`);
      const cached = await invoke<string>("mirror_cache_media", { serial, path: entry.path, requestId });
      const isCurrent = () => alive.current && generation.current === request && useWorkspaceStore.getState().rootPath === rootPath;
      let opened = false;
      try {
        opened = await openWorkspaceFile(cached, { title: entry.name, pane: focusedPane, playMedia: true, readOnly: true, isCurrent });
        if (opened && isCurrent()) setMessage(`已在编辑区预览 ${entry.name}`);
      } finally {
        const release = () => void invoke("mirror_release_media", { requestId }).catch(console.error);
        if (opened) {
          const releaseIfClosed = ({ leftTabs, rightTabs }: ReturnType<typeof useWorkspaceStore.getState>) => {
            if (leftTabs.some(tab => tab.path === cached) || rightTabs.some(tab => tab.path === cached)) return;
            stop();
            release();
          };
          const stop = useWorkspaceStore.subscribe(releaseIfClosed);
          releaseIfClosed(useWorkspaceStore.getState());
        } else {
          release();
        }
      }
      return;
    }
    const content = await invoke<string>(isImage(entry.path) && !/\.svg$/i.test(entry.path) ? "mirror_read_image" : "mirror_read_file", { serial, path: entry.path });
    if (!alive.current) return;
    useWorkspaceStore.getState().openTab({ id: `android:${serial}:${entry.path}`, path: `android://${serial}${entry.path}`, title: entry.name, content, readOnly: true, isExternal: true });
    setMessage(`已在编辑区预览 ${entry.name}`);
  });
  const nodes = (directory: string): FileNode[] => (directories[directory] ?? []).map(entry => ({ ...entry, ...(entry.is_dir ? { children: nodes(entry.path) } : {}) }));
  const disabled = loading || !!busy;
  return <aside aria-label="手机文件管理" className="android-mirror-sidebar relative flex h-full flex-col border-l border-ide-panel-border bg-ide-bg text-ui-sm/4">
    {confirmationDialog}
    {creatingFolder && <CreateNameDialog key={`${serial}:${path}:folder`} title="新建文件夹" description={`位置：${path}`} label="文件夹名称" validate={validateEntryName} onCreate={createFolderFromDialog} onClose={() => setCreatingFolder(false)} />}
    {renameTarget && <CreateNameDialog key={`${serial}:${renameTarget.path}:rename`} title="重命名" description={`位置：${parentDirectory(renameTarget.path)}`} label="新名称" initialName={renameTarget.name} selectBasename={!renameTarget.is_dir} validate={validateEntryName} onCreate={name => rename(renameTarget, name)} onClose={() => setRenameTarget(null)} />}
    <header className="flex items-center gap-2 border-b border-ide-panel-border p-2">
      <span className="font-medium">文件管理</span>
      <div className="android-toolbar-actions">
        <button type="button" title="刷新目录" aria-label="刷新目录" data-allow-keyboard-focus tabIndex={0} disabled={disabled} onClick={() => void browse(path)}>
          <RefreshCw size={14} className={loading ? "motion-safe:animate-spin" : undefined} aria-hidden="true" />
        </button>
        <button type="button" title="最小化文件管理" aria-label="最小化文件管理" data-allow-keyboard-focus tabIndex={0} onClick={onMinimize}><Minus size={14} aria-hidden="true" /></button>
      </div>
    </header>
    <form className="flex gap-1 p-2" onSubmit={event => { event.preventDefault(); if (!disabled) void browse(input.trim().replace(/\/+$/, "") || "/"); }}>
      <button className="ide-compact-icon-button" type="button" title="上级目录" aria-label="上级目录" disabled={disabled || path === "/"} onClick={() => void browse(path.replace(/\/[^/]+\/?$/, "") || "/")}><ArrowUp size={14} /></button>
      <input aria-label="手机目录路径" className="ide-control min-w-0 flex-1 rounded-sm px-1 py-1" value={input} disabled={disabled} onChange={event => setInput(event.target.value)} />
      <button type="submit" disabled={disabled}>打开</button>
      <button className="ide-compact-icon-button" type="button" title="新建文件夹" aria-label="新建文件夹" disabled={disabled} onClick={() => { setCreatingFolder(true); setError(""); }}><FolderPlus size={14} /></button>
    </form>
    {error && <div role="alert" className="break-words p-2 text-ide-status-red">{error}</div>}
    {refreshError && <div role="alert" className="break-words p-2 text-ide-status-red">{refreshError}</div>}
    <div ref={attachList} tabIndex={0} className="explorer-tree min-h-0 flex-1 overflow-hidden outline-none" onDragOver={event => dragOver(event, path)} onDrop={event => drop(event, path)} onDragLeave={fileDrop.leave} onKeyDown={event => { if (disabled) return; if (event.key === "F2" && selection.length === 1) { event.preventDefault(); event.stopPropagation(); setRenameTarget(selection[0]); } if (event.key === "Delete") { event.preventDefault(); event.stopPropagation(); remove(); } if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") { event.preventDefault(); event.stopPropagation(); copy(); } if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") { event.preventDefault(); event.stopPropagation(); void paste(); } }}>
      {newFiles.length > 0 && <button type="button" disabled={!!busy} className="ide-button ide-button-primary absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-sm px-2 py-1 shadow-popover" onClick={() => void copyNewFiles()}><Copy size={14} />复制新增文件（{newFiles.length}）</button>}
      {size.height > 0 && <FileTreeContext.Provider value={{ disabled, serial, dropTarget: fileDrop.target, copy, remove, rename: entry => setRenameTarget(entry), reportDragError: message => { if (alive.current) setError(message); }, paste: directory => { void paste(directory); }, dragOver, drop }}><Tree<FileNode> dndManager={treeDndManager} key={browseRevision} data={nodes(path)} idAccessor="path" width={size.width} height={size.height} rowHeight={28} indent={16} openByDefault={false} disableDrag disableDrop disableEdit onSelect={selected => setSelection(selected.map(node => node.data))} onToggle={id => { void expand(id); }} onActivate={node => { if (!node.data.is_dir && !disabled) void preview(node.data); }}>
        {AndroidFileNode}
      </Tree></FileTreeContext.Provider>}
      {!loading && directories[path]?.length === 0 && <p className="p-2 text-ide-text-muted">此目录为空</p>}
    </div>
    <div role="status" className="break-words border-t border-ide-panel-border p-2 text-ide-text-secondary">{busy || (loading ? "正在读取目录…" : message || "拖入手机文件夹可移动；拖到本地可下载；列表按名称排序")}</div>
  </aside>;
}

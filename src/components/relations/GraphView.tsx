import { useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import * as ContextMenu from "@/utils/nativeMenu";
import { ChevronDown, ChevronRight, FileText } from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { queryReverseTree, type useGraphData } from "@/hooks/useGraphData";
import { FileOperationHistory } from "@/features/files/utils/fileOperationHistory";
import { isWithinPath, pathKey, samePath } from "@/utils/paths";
import { findWorkspaceFile, openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { fsApi, type GraphCategory } from "@/utils/api";
import { findGraphFile, isMissingGraphFile as isMissing } from "@/features/graph/utils/graphData";
import { changeTreeNode, parseTreeGraph, type TreeGraphNode } from "@/features/graph/utils/treeGraph";
import { openContextMenuFromKeyboard } from "@/utils/contextMenu";
import { flushEditorContent, flushPendingWrites, useWorkspaceStore } from "@/stores/workspaceStore";
import { CreateNameDialog } from "@/components/explorer/CreateNameDialog";
import { RenameFileDialog } from "@/components/explorer/RenameFileDialog";
import { FileIcon } from "@/components/explorer/FileIcon";
import { openCategoryTerminal } from "@/components/explorer/categoryTerminal";
import { useDeleteConfirmation } from "@/components/explorer/useDeleteConfirmation";
import { matchTreeName, useNameSpeedSearch } from "@/components/explorer/useTreeSpeedSearch";
import { currentFileDrag, fileDragKind, fileDropHighlight, graphDragEntries, readFileDrag, startFileDrag, useFileDropTarget } from "@/components/explorer/fileDrag";

const filename = (path: string) => path.split(/[\\/]/).pop() || path;
const isTreeFile = (path: string) => /\.tree$/i.test(path);
const fileId = (category: string, path: string) => JSON.stringify([category, pathKey(path)]);

type GraphFileEntry = { category: string; path: string };

function newGraphLinks(category: GraphCategory, paths: readonly string[], entries?: readonly { file: boolean }[]) {
  if (!paths.every(isTreeFile) || entries?.some(entry => !entry.file)) return null;
  const existing = new Set(category.files.map(pathKey));
  return [...new Map(paths.map(path => [pathKey(path), path])).values()].filter(path => !existing.has(pathKey(path)));
}

function containsLine(node: TreeGraphNode, line: number): boolean {
  return node.id + 1 === line || node.children.some(child => containsLine(child, line));
}

function findNodePath(nodes: TreeGraphNode[], line: number, ancestors: string[] = []): string[] | null {
  for (const node of nodes) {
    const path = [...ancestors, node.name];
    if (node.id + 1 === line) return path;
    const found = findNodePath(node.children, line, path);
    if (found) return found;
  }
  return null;
}

function TreeNode({ node, onLocate, location, counts }: { node: TreeGraphNode; onLocate: (line: number) => void; location: { line: number } | null; counts: Map<string, number> }) {
  const [expanded, setExpanded] = useState(false);
  const target = useRef<HTMLButtonElement>(null);
  const selected = location?.line === node.id + 1;
  useEffect(() => {
    if (location && node.children.some(child => containsLine(child, location.line))) setExpanded(true);
    if (selected) target.current?.scrollIntoView({ block: "nearest" });
  }, [location, node, selected]);
  return <div>
    <div data-graph-node={node.name} data-graph-node-line={node.id + 1} className={`flex items-center hover:bg-ide-graph-category-hover rounded-sm ${selected ? "text-ide-accent" : ""}`}>
      {node.children.length ? <button type="button" className="ide-compact-icon-button" aria-label={`${expanded ? "折叠" : "展开"} ${node.name}`} aria-expanded={expanded} onClick={event => { if (event.detail < 2) setExpanded(value => !value); }}><ChevronRight size={14} className={expanded ? "rotate-90" : ""} /></button> : <span className="w-6 shrink-0" />}
      <button ref={target} type="button" data-graph-row className="text-left truncate py-0.5 min-w-0 flex-1 flex items-center gap-1" title={`${node.name} · 单击展开，双击定位`} aria-expanded={node.children.length ? expanded : undefined} onClick={event => { if (event.detail < 2) setExpanded(value => !value); }} onDoubleClick={() => onLocate(node.id + 1)}><span className="truncate">{node.name}</span>{(counts.get(node.name) ?? 0) > 1 && <span className="shrink-0 text-ui-2xs text-ide-status-yellow">×{counts.get(node.name)}</span>}</button>
    </div>
    {expanded && <div className="ml-2 pl-2 border-l border-ide-panel-border">{node.children.map(child => <TreeNode key={child.id} node={child} onLocate={onLocate} location={location} counts={counts} />)}</div>}
  </div>;
}

function TreeFile({ path, root, missing, counts, selected, searchMatch, location, label, searchRef, onSelect, onLocate, onDragStart }: {
  path: string;
  root: string;
  missing: boolean;
  counts: Map<string, number>;
  selected: boolean;
  searchMatch: boolean;
  location: { line: number } | null;
  label: ReactNode;
  searchRef: (element: HTMLButtonElement | null) => void;
  onSelect: (event: ReactMouseEvent) => void;
  onLocate: (line: number) => void;
  onDragStart: (event: DragEvent) => void;
}) {
  const revision = useWorkspaceStore(state => state.indexRevision);
  useEffect(() => { if (location && !missing) setExpanded(true); }, [location, missing]);
  const buffer = useWorkspaceStore(state => findWorkspaceFile([...state.leftTabs, ...state.rightTabs], path)?.content);
  const [nodes, setNodes] = useState<TreeGraphNode[] | null>(null);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded || missing) return;
    let live = true;
    setError(""); setNodes(null);
    (buffer !== undefined ? Promise.resolve(buffer) : fsApi.readTreeFile(path))
      .then(content => { if (live) setNodes(parseTreeGraph(content)); })
      .catch(cause => { if (live) setError("读取图谱失败：" + String(cause)); });
    return () => { live = false; };
  }, [path, revision, buffer, expanded, missing]);
  const open = async (line = 1) => {
    if (missing) return;
    try {
      if (useWorkspaceStore.getState().rootPath !== root || !await openWorkspaceFile(path)) return;
      onLocate(line);
    } catch (cause) { setError("打开文件失败：" + String(cause)); }
  };
  return <div className="ml-4" data-graph-file={path}>
    <div className={`flex items-center rounded-sm ${selected ? "bg-ide-graph-category-selected text-ide-text-on-accent" : "hover:bg-ide-graph-category-hover"} ${searchMatch ? "ring-1 ring-inset ring-ide-warning/60" : ""} ${missing ? "text-ide-text-muted opacity-60" : ""}`}>
      <button disabled={missing} type="button" aria-label={`${expanded ? "折叠" : "展开"} ${filename(path)}`} aria-expanded={expanded} className="ide-compact-icon-button" onClick={() => setExpanded(!expanded)}><ChevronRight size={14} className={expanded ? "rotate-90" : ""} /></button>
      <button ref={searchRef} type="button" data-graph-row aria-pressed={selected} title={missing ? `${path}\n文件已不存在，可取消关联` : path} aria-expanded={expanded && !missing} className="flex items-center gap-1 min-w-0 flex-1 text-left py-1"
        draggable={!missing} onDragStart={onDragStart}
        onClick={event => {
          const modified = event.ctrlKey || event.metaKey || event.shiftKey;
          if (event.detail >= 2) return;
          onSelect(event);
          if (!missing && !modified) setExpanded(previous => !previous);
        }}
        onDoubleClick={event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey) void open(); }}>
        <FileText size={14} className="shrink-0" /><span className="truncate">{label ?? filename(path)}</span>
      </button>
    </div>
    {expanded && !missing && <div className="ml-3 border-l border-ide-panel-border pl-2">
      {error ? <p role="alert" className="text-ide-status-red break-words">{error}</p> : nodes === null ? <p className="text-ide-text-muted p-1">正在加载…</p> : nodes.length ? nodes.map(node => <TreeNode key={node.id} node={node} onLocate={line => void open(line)} location={location} counts={counts} />) : <p className="text-ide-text-muted p-1">暂无图谱节点。</p>}
    </div>}
    {!missing && !expanded && error && <p role="alert" className="text-ide-status-red break-words">{error}</p>}
  </div>;
}

export function GraphView({ active, data }: { active: boolean; data: ReturnType<typeof useGraphData> }) {
  const root = useWorkspaceStore(state => state.rootPath);
  const graphLocation = useWorkspaceStore(state => state.graphLocation);
  const locateSignal = useWorkspaceStore(state => state.locateSignal);
  const partitionSearchPaths = useWorkspaceStore(state => state.partitionSearchPaths);
  const { categories, counts: nodeCounts, error: loadError, refresh } = data;
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const fileDrop = useFileDropTarget();
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const selectionAnchor = useRef<string | null>(null);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const handledGraphLocation = useRef<typeof graphLocation>(null);
  const handledLocateSignal = useRef(locateSignal);
  const [contextCategory, setContextCategory] = useState<string | null>(null);
  const [contextFile, setContextFile] = useState<string | null>(null);
  const [contextNode, setContextNode] = useState<string | null>(null);
  const [contextNodePath, setContextNodePath] = useState<{ path: string; line: number } | null>(null);
  const [locatedFile, setLocatedFile] = useState<{ id: string; location: NonNullable<typeof graphLocation> } | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const selectedCategory = categories.find(category => category.name === selectedFolder);
  useEffect(() => {
    const state = useWorkspaceStore.getState();
    if (!active || state.sidebarMode !== "graph") return;
    const paths = selectedCategory?.files.filter(path => !isMissing(selectedCategory, path)) ?? null;
    if (paths === partitionSearchPaths || (paths && partitionSearchPaths?.length === paths.length
      && paths.every((path, index) => path === partitionSearchPaths[index]))) return;
    state.setPartitionSearchPaths(paths);
  }, [active, selectedCategory, partitionSearchPaths]);
  const [rename, setRename] = useState<GraphCategory | null>(null);
  const [renameFile, setRenameFile] = useState<string | null>(null);
  const busy = useRef(false);
  const renameHistory = useRef(new FileOperationHistory()).current;
  const containerRef = useRef<HTMLDivElement>(null);
  const { confirmDelete, confirmationDialog } = useDeleteConfirmation(root, () => containerRef.current);
  const searchTargets = useRef(new Map<string, HTMLButtonElement>());
  const [searchSelected, setSearchSelected] = useState<string | null>(null);
  const categoryId = (name: string) => JSON.stringify([name]);
  const searchEntries = categories.flatMap(category => [
    { id: categoryId(category.name), name: category.name, category: category.name, file: false },
    ...category.files.map(path => ({ id: fileId(category.name, path), name: filename(path), category: category.name, file: true })),
  ]);
  const speedSearch = useNameSpeedSearch({
    label: "图谱目录快速搜索",
    entries: () => searchEntries,
    selectedId: () => searchSelected,
    select: id => {
      setSearchSelected(id);
      const entry = searchEntries.find(item => item.id === id);
      if (entry?.file) setExpandedCategories(previous => {
        if (previous.has(entry.category)) return previous;
        const next = new Set(previous); next.add(entry.category); return next;
      });
    },
    activate: id => {
      const target = searchTargets.current.get(id);
      if (searchEntries.find(entry => entry.id === id)?.file) {
        selectOnlyFile(id);
        target?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      } else target?.click();
    },
    focus: () => containerRef.current?.focus(),
  }, root);
  const resetSpeedSearch = speedSearch.reset;
  useEffect(() => { searchTargets.current.get(searchSelected ?? "")?.scrollIntoView({ block: "nearest" }); }, [searchSelected, expandedCategories]);
  useEffect(() => {
    renameHistory.selectProject(root);
    setSearchSelected(null);
  }, [root, renameHistory]);
  const registerSearchTarget = (id: string, element: HTMLButtonElement | null) => {
    if (element) searchTargets.current.set(id, element);
    else searchTargets.current.delete(id);
  };
  const filteredCategories = speedSearch.filterTerm ? categories.filter(category =>
    matchTreeName(category.name, speedSearch.filterTerm) || category.files.some(path => matchTreeName(filename(path), speedSearch.filterTerm))) : categories;
  const isCategoryExpanded = (name: string) => !!speedSearch.filterTerm || expandedCategories.has(name);
  const visibleFiles = (category: GraphCategory) => category.files.filter(path =>
    !speedSearch.filterTerm || matchTreeName(category.name, speedSearch.filterTerm) || matchTreeName(filename(path), speedSearch.filterTerm));
  const canCopy = ({ category, path }: GraphFileEntry) => {
    const group = categories.find(item => item.name === category);
    return group && !isMissing(group, path);
  };
  const selection = categories.flatMap(category => category.files
    .filter(path => selectedFiles.has(fileId(category.name, path)))
    .map(path => ({ category: category.name, path })));
  const operationEntries = (entry: GraphFileEntry) => selectedFiles.has(fileId(entry.category, entry.path)) ? selection : [entry];
  const selectOnlyFile = (id: string) => {
    setSelectedFolder(null);
    selectionAnchor.current = id;
    setSelectedFiles(new Set([id]));
  };
  const selectFolder = (name: string) => {
    setSelectedFolder(name);
    selectionAnchor.current = null;
    setSelectedFiles(new Set());
  };
  const selectFile = (event: ReactMouseEvent, id: string) => {
    const toggle = event.ctrlKey || event.metaKey;
    setSelectedFolder(null);
    if (event.shiftKey) {
      const visibleIds = filteredCategories.filter(category => isCategoryExpanded(category.name)).flatMap(category =>
        visibleFiles(category).map(path => fileId(category.name, path)));
      const anchor = visibleIds.indexOf(selectionAnchor.current ?? "");
      const end = visibleIds.indexOf(id);
      if (anchor >= 0 && end >= 0) {
        const range = visibleIds.slice(Math.min(anchor, end), Math.max(anchor, end) + 1);
        setSelectedFiles(previous => new Set(toggle ? [...previous, ...range] : range));
        return;
      }
    }
    selectionAnchor.current = id;
    setSelectedFiles(previous => {
      const next = new Set(toggle ? previous : []);
      if (toggle && next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const dragFile = (event: DragEvent, category: string, path: string) => {
    const selected = operationEntries({ category, path }).filter(canCopy).map(entry => ({ ...entry, file: true }));
    startFileDrag(event, "graph", { path, file: true, category }, selected);
  };
  useEffect(() => {
    if (!active) {
      handledLocateSignal.current = locateSignal;
      return;
    }
    const state = useWorkspaceStore.getState();
    const location = graphLocation !== handledGraphLocation.current ? graphLocation : null;
    if (!location && handledLocateSignal.current === locateSignal) return;
    if (!categories.length) return;
    if (!location && state.locateSidebarMode && state.locateSidebarMode !== "graph") {
      handledLocateSignal.current = locateSignal;
      return;
    }
    const tabs = state.focusedPane === "left" ? state.leftTabs : state.rightTabs;
    const activeId = state.focusedPane === "left" ? state.activeLeftTabId : state.activeRightTabId;
    const path = location?.path ?? state.locatePath ?? tabs.find(tab => tab.id === activeId)?.path;
    handledLocateSignal.current = locateSignal;
    handledGraphLocation.current = graphLocation;
    if (!path) return;
    const matching = categories.filter(item => findGraphFile(item, path));
    const category = matching.find(item => fileId(item.name, path) === selectionAnchor.current) ?? matching[0];
    if (!category) return;
    const id = fileId(category.name, path);
    resetSpeedSearch();
    setSearchSelected(null);
    selectOnlyFile(id);
    if (location) setLocatedFile({ id, location });
    else containerRef.current?.focus({ preventScroll: true });
    setExpandedCategories(previous => { const next = new Set(previous); next.add(category.name); return next; });
  }, [active, locateSignal, graphLocation, categories, resetSpeedSearch]);
  useEffect(() => {
    if (active && selectedFiles.size === 1) {
      const [id] = selectedFiles;
      searchTargets.current.get(id)?.scrollIntoView({ block: "nearest" });
    }
  }, [active, selectedFiles, expandedCategories]);
  const menuCategory = categories.find(category => category.name === contextCategory);
  const menuFile = menuCategory && contextFile ? { category: menuCategory.name, path: contextFile } : null;
  const dialogFromMenu = useRef(false);
  useEffect(() => {
    setCreating(false); setRename(null); setContextFile(null); setContextCategory(null); setContextNode(null); setError("");
    setSelectedFiles(new Set());
    setSelectedFolder(null);
    setLocatedFile(null);
    selectionAnchor.current = null;
  }, [root]);
  const link = async (name: string, paths: string[], sourceEntries: GraphFileEntry[] = []) => {
    setError("");
    try {
      if (!paths.length || !paths.every(isTreeFile)) throw new Error("图谱分类仅接受 .tree 文件");
      if (sourceEntries.length) await fsApi.moveGraphFiles(name, paths, sourceEntries);
      else await fsApi.linkGraphFiles(name, paths);
      if (useWorkspaceStore.getState().rootPath !== root) return;
      setExpandedCategories(previous => { const next = new Set(previous); next.add(name); return next; });
      await refresh();
    } catch (cause) { if (useWorkspaceStore.getState().rootPath === root) setError(String(cause)); }
  };
  const copyFiles = async (entries: GraphFileEntry[]) => {
    const paths = [...new Map(entries.filter(canCopy).map(entry => [pathKey(entry.path), entry.path])).values()];
    if (!paths.length) return;
    setError("");
    try {
      await flushPendingWrites();
      if (useWorkspaceStore.getState().rootPath === root) await fsApi.writeFileClipboard(paths, false);
    } catch (cause) { if (useWorkspaceStore.getState().rootPath === root) setError(String(cause)); }
  };
  const pasteLinks = async (category: GraphCategory) => {
    setError("");
    try {
      const { paths } = await fsApi.readFileClipboard();
      if (useWorkspaceStore.getState().rootPath !== root) return;
      if (!paths.length) throw new Error("剪贴板中没有 .tree 文件。");
      const newPaths = newGraphLinks(category, paths);
      if (!newPaths) throw new Error("图谱分类仅接受 .tree 文件");
      if (newPaths.length) await link(category.name, newPaths);
    } catch (cause) { if (useWorkspaceStore.getState().rootPath === root) setError(String(cause)); }
  };
  const categoryDragOver = (event: DragEvent, category: GraphCategory) => {
    if (!fileDragKind(event.dataTransfer)) return;
    const drag = currentFileDrag(event.dataTransfer);
    const newPaths = drag && newGraphLinks(category, drag.entries.map(entry => entry.path), drag.entries);
    const canLink = !drag || Boolean(newPaths && (newPaths.length
      || graphDragEntries(drag).some(entry => entry.category !== category.name)));
    fileDrop.over(event, canLink ? "link" : "none", canLink ? category.name : null);
  };
  const drop = (event: DragEvent, category: GraphCategory) => {
    if (!fileDragKind(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const { paths, invalidList } = readFileDrag(event.dataTransfer);
    if (invalidList || !paths.length) { setError("无效的文件拖拽数据"); return; }
    const drag = currentFileDrag(event.dataTransfer);
    const newPaths = newGraphLinks(category, paths, drag?.entries);
    if (!newPaths) {
      setError("图谱分类仅接受 .tree 文件");
      return;
    }
    const sourceEntries = graphDragEntries(drag).filter(entry => entry.category !== category.name);
    if (sourceEntries.length) void link(category.name, paths, sourceEntries);
    else if (newPaths.length) void link(category.name, newPaths);
  };

  const linkRef = useRef(link);
  linkRef.current = link;
  useEffect(() => {
    const receive = (event: Event) => {
      const { category, paths } = (event as CustomEvent<{ category?: string; paths: string[] }>).detail;
      if (category) void linkRef.current(category, paths);
      else setError("请将 .tree 文件拖入图谱分类，不能放在根目录。");
    };
    window.addEventListener("nexusdesk-graph-drop", receive);
    return () => window.removeEventListener("nexusdesk-graph-drop", receive);
  }, [root]);

  const openReverseTree = async (name: string) => {
    try {
      const reverseTree = await queryReverseTree(name);
      useWorkspaceStore.getState().openTab({ id: `reverse-tree:${root}:${name}:${Date.now()}`, path: `reverse-tree:${name}`, title: `反向树 · ${name}`, content: "", reverseTree, markdownMode: "preview" });
    } catch (cause) { setError(String(cause)); }
  };

  const remove = async (category: GraphCategory | null, entries: GraphFileEntry[] = []) => {
    if (busy.current) return;
    busy.current = true;
    setError("");
    try {
      const confirmed = await confirmDelete(category
        ? { title: "删除图谱分类", description: "删除分类及其文件关联，磁盘中的实际文件会保留。", paths: [category.name] }
        : { title: "取消关联", description: "移除以下分类中的文件关联，磁盘中的文件会保留。", paths: entries.map(entry => `[${entry.category}] ${entry.path}`), confirmLabel: "取消关联" });
      if (!confirmed || useWorkspaceStore.getState().rootPath !== root) return;
      if (category) {
        await fsApi.editGraphCategory(category.name, null);
      } else {
        await fsApi.removeGraphFiles(entries);
      }
      if (useWorkspaceStore.getState().rootPath !== root) return;
      if (category) {
        renameHistory.clear();
        setSelectedFolder(previous => previous === category.name ? null : previous);
      }
      const removed = new Set(category ? category.files.map(path => fileId(category.name, path)) : entries.map(entry => fileId(entry.category, entry.path)));
      setSelectedFiles(previous => new Set([...previous].filter(id => !removed.has(id))));
      if (selectionAnchor.current && removed.has(selectionAnchor.current)) selectionAnchor.current = null;
      await refresh();
    } catch (cause) { if (useWorkspaceStore.getState().rootPath === root) setError(String(cause)); }
    finally { busy.current = false; }
  };

  const deleteNode = async (name: string, target: { path: string; line: number }) => {
    if (busy.current) return;
    busy.current = true;
    setError("");
    try {
      const nodePath = findNodePath(parseTreeGraph(findWorkspaceFile([...useWorkspaceStore.getState().leftTabs, ...useWorkspaceStore.getState().rightTabs], target.path)?.content ?? await fsApi.readTreeFile(target.path)), target.line);
      const location = nodePath?.join(" > ") ?? name;
      const confirmed = await confirmDelete({ title: "删除节点及子节点", description: `将删除节点“${name}”及其全部子节点。\n所在层级：${location}`, paths: [], confirmLabel: "删除节点" });
      if (!confirmed || useWorkspaceStore.getState().rootPath !== root) return;
      flushEditorContent();
      await flushPendingWrites();
      const state = useWorkspaceStore.getState();
      const tab = findWorkspaceFile([...state.leftTabs, ...state.rightTabs], target.path);
      const current = tab?.content ?? await fsApi.readFile(target.path);
      const next = changeTreeNode(current, target.line, "delete");
      if (next === current) return;
      if (tab) {
        const pane = state.leftTabs.some(item => item.id === tab.id) ? "left" : "right";
        state.updateTabContent(tab.id, next, pane);
        await flushPendingWrites();
      } else await fsApi.writeFile(target.path, next);
      await refresh();
    } catch (cause) { if (useWorkspaceStore.getState().rootPath === root) setError(String(cause)); }
    finally { busy.current = false; }
  };

  const renameCategory = async (from: string, to: string) => {
    if (from === to) return;
    if (busy.current) throw new Error("请等待当前操作完成");
    busy.current = true;
    setError("");
    const apply = async (source: string, target: string) => {
      if (useWorkspaceStore.getState().rootPath !== root) throw new Error("工作区已切换");
      await fsApi.editGraphCategory(source, target);
      if (useWorkspaceStore.getState().rootPath !== root) return;
      setSelectedFolder(previous => previous === source ? target : previous);
      setExpandedCategories(previous => {
        if (!previous.has(source)) return previous;
        const next = new Set(previous);
        next.delete(source);
        next.add(target);
        return next;
      });
      await refresh();
    };
    try {
      await apply(from, to);
      if (useWorkspaceStore.getState().rootPath === root) {
        renameHistory.record({ undo: () => apply(to, from), redo: () => apply(from, to) });
      }
    } finally {
      busy.current = false;
    }
  };

  const replayRename = async (redo = false) => {
    if (busy.current) return;
    busy.current = true;
    setError("");
    containerRef.current?.focus();
    try { await renameHistory.replay(redo); }
    catch (cause) { if (useWorkspaceStore.getState().rootPath === root) setError(String(cause)); }
    finally { busy.current = false; }
  };

  const beginRename = (category: GraphCategory) => {
    containerRef.current?.focus();
    setRename(category);
  };

  const beginFileRename = (entry: GraphFileEntry) => {
    containerRef.current?.focus();
    setError("");
    setRenameFile(entry.path);
  };

  return <ContextMenu.Root>
    <ContextMenu.Trigger asChild disabled={!root} onContextMenu={event => {
      if (!root) event.preventDefault();
      const target = event.target as HTMLElement;
      const node = target.closest<HTMLElement>("[data-graph-node-line]");
      const fileElement = target.closest<HTMLElement>("[data-graph-file]");
      const file = node ? null : fileElement?.dataset.graphFile ?? null;
      const category = target.closest<HTMLElement>("[data-graph-category]")?.dataset.graphCategory;
      if (category && file && !selectedFiles.has(fileId(category, file))) selectOnlyFile(fileId(category, file));
      if (category && !file && !node) selectFolder(category);
      setContextCategory(category ?? null);
      setContextFile(file);
      setContextNode(node?.dataset.graphNode ?? null);
      setContextNodePath(node && fileElement ? { path: fileElement.dataset.graphFile!, line: Number(node.dataset.graphNodeLine) } : null);
    }}>
      <div ref={containerRef} data-graph-root tabIndex={0} onKeyDown={event => {
        if (!active || event.defaultPrevented || event.nativeEvent.isComposing || renameFile) return;
        const target = event.target as HTMLElement;
        if (target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
        if (root && !event.altKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
          event.preventDefault(); event.stopPropagation();
          void replayRename(event.shiftKey);
          return;
        }
        const selectedId = selectedFolder ? categoryId(selectedFolder) : selectionAnchor.current;
        const menuTarget = target !== event.currentTarget ? target : searchTargets.current.get(selectedId ?? "");
        openContextMenuFromKeyboard(event, menuTarget);
        if (event.defaultPrevented) return;
        const node = target.closest<HTMLElement>("[data-graph-node-line]");
        const file = node ? null : target.closest<HTMLElement>("[data-graph-file]")?.dataset.graphFile;
        const category = selectedCategory;
        if (event.altKey || event.shiftKey) return;
        if (event.ctrlKey || event.metaKey) {
          const key = event.key.toLowerCase();
          if (key === "c" && !node && selection.some(canCopy)) {
            event.preventDefault(); event.stopPropagation(); void copyFiles(selection);
          } else if (key === "v" && !file && !node && category) {
            event.preventDefault(); event.stopPropagation(); void pasteLinks(category);
          }
          return;
        }
        if (event.key === "F2" && !node) {
          if (category && !file) {
            beginRename(category);
          } else {
            const entry = selection.length === 1 ? selection[0] : undefined;
            if (!entry || !canCopy(entry) || (file && !samePath(entry.path, file))) return;
            beginFileRename(entry);
          }
          event.preventDefault(); event.stopPropagation();
        } else if (event.key === "Delete") {
          if (node) {
            const path = node.closest<HTMLElement>("[data-graph-file]")?.dataset.graphFile;
            const name = node.dataset.graphNode;
            const line = Number(node.dataset.graphNodeLine);
            if (!path || !name || line <= 0) return;
            void deleteNode(name, { path, line });
          } else if (!file && category) {
            void remove(category);
          } else if (selection.length) {
            void remove(null, selection);
          } else return;
          event.preventDefault(); event.stopPropagation();
        }
      }} onKeyDownCapture={speedSearch.onKeyDownCapture} className="relative flex flex-col h-full overflow-hidden text-ui-sm/4"
        onDragOver={event => fileDrop.over(event, "none")}
        onDragLeave={fileDrop.leave}
        onDrop={event => { event.preventDefault(); event.stopPropagation(); if (root) setError("请将 .tree 文件拖入图谱分类，不能放在根目录。"); }}>
        {speedSearch.searchBox}
        <div className="flex-1 min-h-0 overflow-auto p-1 cursor-default" onClick={event => {
          if ((event.target as Element).closest("button, [data-graph-file]")) return;
          setSelectedFiles(new Set());
          setSelectedFolder(null);
          selectionAnchor.current = null;
          containerRef.current?.focus({ preventScroll: true });
        }}>
        {(error || loadError) && <p role="alert" className="text-ide-status-red break-words px-2 py-1">{error || loadError}</p>}
        {!root || !categories.length ? <p className="p-4 text-ide-text-muted text-center">暂无图谱分类。</p> : filteredCategories.map(category => {
          const expanded = isCategoryExpanded(category.name);
          const selected = selectedFolder === category.name;
          const searchMatch = !!speedSearch.searchBox && searchSelected === categoryId(category.name);
          return <div key={category.name} data-graph-category={category.name}
            onDragOver={event => categoryDragOver(event, category)}
            onDrop={event => drop(event, category)}
          >
            <button
              ref={element => registerSearchTarget(categoryId(category.name), element)}
              type="button"
              data-graph-row
              className={`flex h-6 w-full items-center gap-1 px-1 text-left text-ui-title cursor-default rounded-sm ${fileDrop.target === category.name ? fileDropHighlight : selected ? "bg-ide-graph-category-selected text-ide-text-on-accent" : "hover:bg-ide-graph-category-hover"} ${searchMatch ? "ring-1 ring-inset ring-ide-warning/60" : ""}`}
              aria-expanded={expanded}
              aria-pressed={selected}
              onClick={() => {
                selectFolder(category.name);
                setExpandedCategories(previous => {
                  const next = new Set(previous);
                  if (next.has(category.name)) next.delete(category.name);
                  else next.add(category.name);
                  return next;
                });
              }}
            >
              <span className="w-4 shrink-0 flex justify-center" aria-hidden="true">{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
              <FileIcon name={category.name} directory open={expanded} /><span className="truncate ml-1">{speedSearch.highlight(category.name)}</span>
            </button>
            {expanded && visibleFiles(category).map(path => {
              const id = fileId(category.name, path);
              return <TreeFile key={path} path={path} root={root} missing={isMissing(category, path)} counts={nodeCounts}
                label={speedSearch.highlight(filename(path))}
                searchRef={element => registerSearchTarget(id, element)} selected={selectedFiles.has(id)}
                searchMatch={!!speedSearch.searchBox && searchSelected === id}
                location={locatedFile?.id === id ? locatedFile.location : null}
                onLocate={line => {
                  const state = useWorkspaceStore.getState();
                  state.locateGraph(path, line, state.focusedPane);
                  const updated = useWorkspaceStore.getState();
                  // 文件打开完成时，保留用户在等待期间更新的选区。
                  handledLocateSignal.current = updated.locateSignal;
                  handledGraphLocation.current = updated.graphLocation;
                  if (updated.graphLocation) setLocatedFile({ id, location: updated.graphLocation });
                }}
                onSelect={event => selectFile(event, id)} onDragStart={event => dragFile(event, category.name, path)} />;
            })}
          </div>;
        })}
        {!!categories.length && !filteredCategories.length && <p className="p-4 text-ide-text-muted text-center">无匹配目录或文件。</p>}
        </div>
      </div>
    </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content className="ide-menu w-52 text-ui-sm/4" collisionPadding={8} aria-label="图谱分类操作" onCloseAutoFocus={event => { if (dialogFromMenu.current) { event.preventDefault(); dialogFromMenu.current = false; } }}>
      {!contextFile && !contextNode && <ContextMenu.Item className="ide-menu-item" onSelect={() => { dialogFromMenu.current = true; setCreating(true); }}>新建分类...</ContextMenu.Item>}
      {!contextFile && !contextNode && <ContextMenu.Item className="ide-menu-item" disabled={!renameHistory.canUndo} onSelect={() => { dialogFromMenu.current = true; void replayRename(); }}>撤销重命名 <span className="ml-auto text-ide-text-muted">Ctrl+Z</span></ContextMenu.Item>}
      {menuFile && <>
        <ContextMenu.Item disabled={!canCopy(menuFile)} className="ide-menu-item" onSelect={() => { void revealItemInDir(menuFile.path).catch(cause => setError(String(cause))); }}>打开文件所在目录</ContextMenu.Item>
        {root && isWithinPath(menuFile.path, root) && <ContextMenu.Item disabled={!canCopy(menuFile)} className="ide-menu-item" onSelect={() => {
          dialogFromMenu.current = true;
          const state = useWorkspaceStore.getState();
          state.setSidebarMode("physical");
          state.triggerLocate(menuFile.path);
        }}>定位到物理分区</ContextMenu.Item>}
        <ContextMenu.Item disabled={!operationEntries(menuFile).some(canCopy)} className="ide-menu-item" onSelect={() => void copyFiles(operationEntries(menuFile))}>复制 <span className="ml-auto text-ide-text-muted">Ctrl+C</span></ContextMenu.Item>
        <ContextMenu.Item disabled={operationEntries(menuFile).length !== 1 || !canCopy(menuFile)} className="ide-menu-item" onSelect={() => {
          dialogFromMenu.current = true;
          beginFileRename(menuFile);
        }}>重命名... <span className="ml-auto text-ide-text-muted">F2</span></ContextMenu.Item>
        <ContextMenu.Item className="ide-menu-item" onSelect={() => { dialogFromMenu.current = true; void remove(null, operationEntries(menuFile)); }}>取消关联... <span className="ml-auto text-ide-text-muted">Delete</span></ContextMenu.Item>
      </>}
      {menuCategory && !menuFile && !contextNode && <>
        <ContextMenu.Item className="ide-menu-item" disabled={!root} onSelect={() => {
          if (!root) return;
          setError("");
          void openCategoryTerminal(root, menuCategory.name, "graph").catch(cause => setError(String(cause)));
        }}>打开所在目录（终端）</ContextMenu.Item>
        <ContextMenu.Separator className="h-px my-1 bg-ide-panel-border" />
        <ContextMenu.Item className="ide-menu-item" onSelect={() => void pasteLinks(menuCategory)}>粘贴为关联 <span className="ml-auto text-ide-text-muted">Ctrl+V</span></ContextMenu.Item>
        <ContextMenu.Item className="ide-menu-item" onSelect={() => { dialogFromMenu.current = true; beginRename(menuCategory); }}>重命名... <span className="ml-auto text-ide-text-muted">F2</span></ContextMenu.Item>
        <ContextMenu.Item className="ide-menu-item" onSelect={() => { dialogFromMenu.current = true; void remove(menuCategory); }}>删除... <span className="ml-auto text-ide-text-muted">Delete</span></ContextMenu.Item>
      </>}
      {contextNode && (nodeCounts.get(contextNode) ?? 0) > 1 && <ContextMenu.Item className="ide-menu-item" onSelect={() => openReverseTree(contextNode)}>查看反向生成树</ContextMenu.Item>}
      {contextNode && contextNodePath && <ContextMenu.Item className="ide-menu-item" onSelect={() => { dialogFromMenu.current = true; void deleteNode(contextNode, contextNodePath); }}>删除节点及子节点 <span className="ml-auto text-ide-text-muted">Delete</span></ContextMenu.Item>}
    </ContextMenu.Content></ContextMenu.Portal>
    {confirmationDialog}
    {root && renameFile && <RenameFileDialog key={renameFile} root={root} path={renameFile} history={renameHistory} busy={busy}
      validate={name => isTreeFile(name) ? undefined : "图谱文件须保留 .tree 扩展名。"} onClose={() => setRenameFile(null)}
      onIndexPending={() => setError("文件已重命名，正在重试索引更新")} />}
    {rename && root && <CreateNameDialog key={`${root}:${rename.name}`} title="重命名图谱分类" description="修改分类名称，保留文件关联。" label="分类名称" initialName={rename.name}
      validate={name => categories.some(category => category.name !== rename.name && category.name.toLocaleLowerCase() === name.toLocaleLowerCase()) ? "该分类已存在。" : undefined}
      onCreate={name => renameCategory(rename.name, name)} onClose={() => setRename(null)} />}
    {creating && root && <CreateNameDialog key={root} title="新建图谱分类" description="图谱分类跨项目共享，拖入 .tree 文件建立关联。" label="分类名称" validate={name => categories.some(category => category.name.toLocaleLowerCase() === name.toLocaleLowerCase()) ? "该分类已存在。" : undefined} onCreate={async name => { await fsApi.createGraphCategory(name); await refresh(); }} onClose={() => setCreating(false)} />}
  </ContextMenu.Root>;
}

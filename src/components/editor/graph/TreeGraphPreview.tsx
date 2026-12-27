import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import * as ContextMenu from "@/utils/nativeMenu";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import { ReactFlow, Background, Controls, MiniMap, Handle, Position, useNodesState, type Node, type Edge, type NodeProps, type ReactFlowInstance } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { parseTreeGraph, layoutTreeMindMap, changeTreeNode, getTreeSubtree, type ReverseTreeNode, type TreeGraphNode } from "@/features/graph/utils/treeGraph";
import { useGraphData, queryReverseTree } from "@/hooks/useGraphData";
import { samePath } from "@/utils/paths";
import { findWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { fsApi, type TreeFileLinks } from "@/utils/api";
import { RelatedFileCard } from "@/components/relations/RelatedFileCard";

const fileCardRowHeight = 46;
const emptyFileLinks = new Map<number, TreeFileLinks>();
const FileCardContext = createContext<{ pane: "left" | "right"; onError: (message: string) => void } | null>(null);

function MindMapNode({ data }: NodeProps) {
  const root = useWorkspaceStore(state => state.rootPath);
  const fileCardContext = useContext(FileCardContext);
  const files = data.files as TreeFileLinks["files"] | undefined;
  const comment = data.comment ? <span className="ml-1 text-ui-xs text-ide-status-yellow" title={String(data.comment)}>*</span> : null;
  return <>
    <Handle type="target" position={data.side === -1 ? Position.Right : Position.Left} style={{ opacity: 0, pointerEvents: "none" }} />
    <Handle id="left" type="source" position={Position.Left} style={{ opacity: 0, pointerEvents: "none" }} />
    <Handle id="right" type="source" position={Position.Right} style={{ opacity: 0, pointerEvents: "none" }} />
    <div className="mind-map-label" style={files?.length ? { height: "auto" } : undefined}><span className="mind-map-name" style={{ whiteSpace: data.wrap ? "normal" : "nowrap" }}>{String(data.title ?? data.label)}</span>{Number(data.count) > 1 && <span className="mind-map-count">×{String(data.count)}</span>}</div>
    {fileCardContext && !!files?.length && <div className="flex flex-col gap-1 px-1 pb-1">
      {files.map((file, index) => <RelatedFileCard key={index} {...file} root={root} {...fileCardContext} />)}
    </div>}
    {comment}
  </>;
}

const nodeTypes = { mindMap: MindMapNode };
const mindMapAccent = "var(--ide-link)";
const reverseTreeChainColors = [
  mindMapAccent, "var(--mind-map-chain-pink)", "var(--ide-success)", "var(--ide-warning)",
  "var(--ide-syntax-keyword)", "var(--ide-syntax-type)", "var(--ide-syntax-component)", "var(--ide-danger)",
];
const useTreeClipboard = create<{ content: string }>(() => ({ content: "" }));

// 带文件标识的 ID 保留源码位置，并区分重复标签。
function buildTreeNetwork(content: string, path: string, color: string, counts = new Map<string, number>(), fileLinks = emptyFileLinks) {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const labels = new Map(Array.from(fileLinks, ([line, { title, files }]) =>
    [line - 1, { title, minWidth: 176, extraHeight: files.length * fileCardRowHeight }] as const));
  layoutTreeMindMap(parseTreeGraph(content), counts, undefined, labels).forEach(({ node, x, y, width, height, depth, side, parent, wrap }) => {
    const id = `${path}#${node.id + 1}`;
    const links = fileLinks.get(node.id + 1);
    nodes.push({ id, type: "mindMap", position: { x, y },
      data: { label: node.name, title: links?.title, files: links?.files, comment: node.comment, count: counts.get(node.name) ?? 1, filePath: path, line: node.id + 1, side, depth, wrap },
      className: `mind-map-node ${depth === 0 ? "mind-map-root" : depth === 1 ? "mind-map-branch" : node.children.length ? "mind-map-topic" : "mind-map-leaf"}`,
      style: { width, height, "--mind-map-accent": color } as React.CSSProperties });
    if (parent !== undefined) {
      const source = `${path}#${parent + 1}`;
      edges.push({ id: `${source}->${id}`, source, target: id, sourceHandle: side === -1 ? "left" : "right", type: "default", style: { stroke: color, strokeWidth: 1, strokeOpacity: 0.35 } });
    }
  });
  return { nodes, edges };
}

export function TreeGraphPreview({ content, path, pane, previewOnly, reverseTree, onOpenSource, onScrollLine }: { content: string; path: string; pane: "left" | "right"; previewOnly: boolean; onScrollLine?: (line: number) => void; reverseTree?: ReverseTreeNode; onOpenSource?: (path: string, line: number) => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [colorMode, setColorMode] = useState<"light" | "dark">(() => document.documentElement.dataset.theme === "light" ? "light" : "dark");
  useEffect(() => {
    const root = document.documentElement;
    const updateColorMode = () => setColorMode(root.dataset.theme === "light" ? "light" : "dark");
    const observer = new MutationObserver(updateColorMode);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  const clipboard = useTreeClipboard(state => state.content);
  const jump = useWorkspaceStore(state => state.graphLocation);
  const [flow, setFlow] = useState<ReactFlowInstance | null>(null);
  const [location, setLocation] = useState<{ path: string; line: number } | null>(null);
  useEffect(() => {
    if (!jump || !samePath(jump.path, path) || jump.pane !== pane) return;
    setLocation({ path, line: jump.line });
    // 分屏模式下由源码编辑器处理共享请求。
    const editorJump = useWorkspaceStore.getState().editorJump;
    if (previewOnly && editorJump && samePath(editorJump.path, jump.path) && editorJump.line === jump.line && editorJump.pane === jump.pane) {
      useWorkspaceStore.setState({ editorJump: null });
    }
  }, [jump, path, pane, previewOnly]);
  const root = useWorkspaceStore(state => state.rootPath);
  const { counts, error } = useGraphData();
  const indexRevision = useWorkspaceStore(state => state.indexRevision);
  const [queryError, setQueryError] = useState("");
  const [openError, setOpenError] = useState("");
  const [parsedLinks, setParsedLinks] = useState<{
    path: string; content: string; links: Map<number, TreeFileLinks>; error?: string;
  } | null>(null);
  const shouldParseLinks = !reverseTree && content.includes("[");
  useEffect(() => {
    setOpenError("");
    if (!shouldParseLinks) return;
    let live = true;
    fsApi.parseTreeFileLinks(path, content).then(
      links => { if (live) setParsedLinks({ path, content, links: new Map(links.map(link => [link.line, link])) }); },
      error => { if (live) setParsedLinks({ path, content, links: emptyFileLinks, error: String(error) }); },
    );
    return () => { live = false; };
  }, [path, content, shouldParseLinks, indexRevision]);
  const currentLinks = parsedLinks?.path === path && parsedLinks.content === content ? parsedLinks : null;
  const fileLinks = currentLinks?.links ?? emptyFileLinks;
  const [contextNode, setContextNode] = useState<string | null>(null);
  const [nodeDialog, setNodeDialog] = useState<{ node: Node; mode: "edit" | "add"; value: string } | null>(null);
  const [commentDialog, setCommentDialog] = useState<{ node: Node; value: string } | null>(null);
  const graph = useMemo(() => reverseTree
    ? buildReverseTreeNetwork(reverseTree, mindMapAccent, counts)
    : buildTreeNetwork(content, path, mindMapAccent, counts, fileLinks), [content, path, counts, reverseTree, fileLinks]);
  const [activeChain, setActiveChain] = useState<number | "all" | null>(null);
  const displayNodes: Node[] = useMemo(() => {
    if (!reverseTree) return graph.nodes;
    return graph.nodes.map(node => {
      const chainId = node.data.chainId as number | undefined;
      const active = activeChain === "all" || (typeof chainId === "number" && chainId === activeChain) || (chainId === undefined && activeChain !== null);
      const dimmed = activeChain !== null && !active;
      return { ...node, selected: active, className: `${node.className ?? ""}${active ? " reverse-tree-chain-active" : dimmed ? " reverse-tree-chain-dimmed" : ""}` };
    });
  }, [graph.nodes, activeChain, reverseTree]);
  const displayEdges: Edge[] = useMemo(() => {
    if (!reverseTree) return graph.edges;
    return graph.edges.map(edge => {
      const chainId = edge.data?.chainId as number | undefined;
      const active = activeChain === "all" || (typeof chainId === "number" && chainId === activeChain);
      const dimmed = activeChain !== null && !active;
      return { ...edge, style: { ...(edge.style ?? {}), strokeWidth: active ? 2.5 : 1, strokeOpacity: dimmed ? 0.12 : active ? 1 : 0.5 } };
    });
  }, [graph.edges, activeChain, reverseTree]);
  const [nodes, setNodes, onNodesChange] = useNodesState(displayNodes);
  useEffect(() => { setNodes(displayNodes); }, [displayNodes, setNodes]);
  useEffect(() => { setActiveChain(null); }, [graph.nodes]);
  useEffect(() => {
    if (!flow || !location || !samePath(location.path, path)) return;
    const id = `${path}#${location.line}`;
    const target = nodes.find(node => node.id === id);
    if (!target?.measured?.width || !target.measured.height) return;
    setNodes(current => current.map(node => ({ ...node, selected: node.id === id })));
    void flow.fitView({ nodes: [{ id }], duration: 300, minZoom: 0.8, maxZoom: 1.2, padding: 0.5 });
    setLocation(null);
  }, [flow, location, nodes, path, setNodes]);
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !flow) return;
    let frame = 0;
    let panelDragging = false;
    const fitSelection = () => {
      const node = flow.getNodes().find(item => item.selected);
      if (node) void flow.fitView({ nodes: [{ id: node.id }], duration: 0, minZoom: 0.8, maxZoom: 1.2, padding: 0.5 });
    };
    const observer = new ResizeObserver(() => {
      if (panelDragging) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitSelection);
    });
    const onPanelDrag = (event: Event) => {
      panelDragging = (event as CustomEvent<boolean>).detail;
      if (!panelDragging) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(fitSelection);
      }
    };
    observer.observe(container);
    window.addEventListener("terminal-panel-drag", onPanelDrag);
    return () => {
      observer.disconnect();
      window.removeEventListener("terminal-panel-drag", onPanelDrag);
      cancelAnimationFrame(frame);
    };
  }, [flow]);

  const locate = (node: Node) => {
    const filePath = String(node.data.filePath || path);
    useWorkspaceStore.getState().locateGraph(filePath, Number(node.data.line), pane);
  };
  const editComment = () => {
    const node = nodes.find(item => item.id === contextNode);
    if (!node) return;
    setCommentDialog({ node, value: String(node.data.comment ?? "") });
  };
  const updateNode = (node: Node, action: "edit" | "add" | "delete" | "comment" | "paste", value = "") => {
    if (reverseTree) return;
    const state = useWorkspaceStore.getState();
    const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
    const tab = findWorkspaceFile(tabs, path);
    if (tab) state.updateTabContent(tab.id, changeTreeNode(tab.content ?? content, Number(node.data.line), action, value), pane);
  };
  const saveComment = () => {
    if (!commentDialog) return;
    updateNode(commentDialog.node, "comment", commentDialog.value);
    setCommentDialog(null);
  };
  const selectedNode = nodes.find(item => item.id === contextNode);
  const contextName = selectedNode ? String(selectedNode.data.label) : "";
  return <ContextMenu.Root><ContextMenu.Trigger asChild onContextMenu={event => {
    const id = (event.target as HTMLElement).closest<HTMLElement>(".react-flow__node")?.dataset.id;
    const node = nodes.find(item => item.id === id);
    setContextNode(node?.id ?? null);
    if (!node && (!clipboard || reverseTree)) event.preventDefault();
  }}><div ref={containerRef} className="tree-graph-preview h-full min-h-0 relative" aria-label="Tree 网状图预览">
    {(openError || currentLinks?.error || error || queryError) && <p role="alert" className="absolute top-2 left-2 z-10 text-ui-sm/4 text-ide-status-red">{openError || (currentLinks?.error ? "读取关联文件失败：" + currentLinks.error : "读取图谱数据失败：" + (queryError || error))}</p>}
    {reverseTree && <div className="absolute left-3 top-3 z-10 flex flex-col gap-1 rounded-sm bg-ide-overlay px-2 py-1 text-ui-xs text-ide-text-primary" aria-label="反向树图例"><span className="flex items-center gap-1"><ArrowLeft size={14} className="text-ide-text-secondary" />左侧 · 祖先路径</span><span className="flex items-center gap-1"><ArrowRight size={14} className="text-ide-text-secondary" />右侧 · 子树节点</span></div>}
    {shouldParseLinks && parsedLinks?.path !== path ? <p className="p-4 text-ui-title text-ide-text-muted">正在读取节点关联…</p>
      : nodes.length ? <FileCardContext.Provider value={{ pane, onError: setOpenError }}><ReactFlow key={path} onInit={setFlow}
      onMove={event => {
        if (!event || !flow || previewOnly || !onScrollLine) return;
        const bounds = containerRef.current?.getBoundingClientRect();
        if (!bounds) return;
        const center = flow.screenToFlowPosition({ x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 });
        const closest = flow.getNodes().filter(node => node.data.filePath === path).sort((a, b) => {
          const distance = (node: Node) => Math.hypot(node.position.x + (node.measured?.width ?? 0) / 2 - center.x, node.position.y + (node.measured?.height ?? 0) / 2 - center.y);
          return distance(a) - distance(b);
        })[0];
        if (closest) onScrollLine(Number(closest.data.line));
      }}
      onNodeClick={reverseTree ? (_event, node) => setActiveChain(node.data.chainId == null ? "all" : Number(node.data.chainId)) : undefined} onNodeDoubleClick={(_, node) => onOpenSource && node.data.filePath ? onOpenSource(String(node.data.filePath), Number(node.data.line)) : locate(node)} onPaneClick={reverseTree ? () => setActiveChain(null) : undefined} zoomOnDoubleClick={false} onKeyDown={event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if ((event.target as HTMLElement).closest("button")) return;
      const id = (event.target as HTMLElement).closest<HTMLElement>(".react-flow__node")?.dataset.id;
      const node = nodes.find(item => item.id === id);
      if (node) { event.preventDefault(); if (onOpenSource && node.data.filePath) onOpenSource(String(node.data.filePath), Number(node.data.line)); else locate(node); }
      }} nodeTypes={nodeTypes} nodes={nodes} edges={displayEdges} onNodesChange={onNodesChange} fitView minZoom={0.05} maxZoom={3} nodesConnectable={false} forceColorMode={colorMode}>
      <Background /><Controls /><MiniMap nodeColor={mindMapAccent} pannable zoomable />
    </ReactFlow></FileCardContext.Provider> : <p className="p-4 text-ui-title text-ide-text-muted">暂无节点，请在源码中使用缩进编写图谱。</p>}
  </div></ContextMenu.Trigger><ContextMenu.Portal><ContextMenu.Content className="ide-menu w-52 text-ui-sm/4" collisionPadding={8} aria-label="图谱节点操作">
    <ContextMenu.Item className="ide-menu-item" disabled={!contextNode || (counts.get(contextName) ?? 0) < 2} onSelect={async () => {
      if (!contextNode) return;
      try {
        const reverseTree = await queryReverseTree(contextName);
        useWorkspaceStore.getState().openTab({ id: `reverse-tree:${root}:${contextName}:${Date.now()}`, path: `reverse-tree:${contextName}`, title: `反向树 · ${contextName}`, content: "", reverseTree, markdownMode: "preview" });
      } catch (cause) { setQueryError(String(cause)); }
    }}>查看反向生成树</ContextMenu.Item>
    <ContextMenu.Item className="ide-menu-item" disabled={!contextNode || !!reverseTree} onSelect={editComment}>编辑备注</ContextMenu.Item>
    {!reverseTree && <>
      <ContextMenu.Item className="ide-menu-item" disabled={!selectedNode} onSelect={() => {
        if (!selectedNode) return;
        const state = useWorkspaceStore.getState();
        const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
        const tab = findWorkspaceFile(tabs, path);
        if (!tab) return;
        const subtree = getTreeSubtree(tab.content ?? content, Number(selectedNode.data.line));
        if (!subtree) return;
        useTreeClipboard.setState({ content: subtree });
        updateNode(selectedNode, "delete");
      }}>剪切节点</ContextMenu.Item>
      <ContextMenu.Item className="ide-menu-item" disabled={!clipboard} onSelect={() => {
        if (!clipboard) return;
        const state = useWorkspaceStore.getState();
        const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
        const tab = findWorkspaceFile(tabs, path);
        if (!tab) return;
        if (selectedNode) updateNode(selectedNode, "paste", clipboard);
        else {
          const source = tab.content ?? content;
          const newline = source.includes("\r\n") ? "\r\n" : "\n";
          state.updateTabContent(tab.id, source + (source && !source.endsWith("\n") ? newline : "") + clipboard.replace(/\n/g, newline), pane);
        }
        useTreeClipboard.setState({ content: "" });
      }}>粘贴节点{selectedNode ? "（作为子节点）" : "（作为根节点）"}</ContextMenu.Item>
      <ContextMenu.Item className="ide-menu-item" onSelect={() => selectedNode && setNodeDialog({ node: selectedNode, mode: "add", value: "" })}>添加子节点</ContextMenu.Item>
      <ContextMenu.Item className="ide-menu-item" onSelect={() => selectedNode && setNodeDialog({ node: selectedNode, mode: "edit", value: String(selectedNode.data.label) })}>编辑节点</ContextMenu.Item>
      <ContextMenu.Item className="ide-menu-item" onSelect={() => selectedNode && updateNode(selectedNode, "delete")}>删除节点及子节点</ContextMenu.Item>
    </>}
  </ContextMenu.Content></ContextMenu.Portal>
  <Dialog.Root open={!!nodeDialog} onOpenChange={open => { if (!open) setNodeDialog(null); }}>
    <DialogShell>
      <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3"><Dialog.Title>{nodeDialog?.mode === "add" ? "添加子节点" : "编辑节点"}</Dialog.Title><Dialog.Close className="ide-compact-icon-button" aria-label="关闭"><X size={14} /></Dialog.Close></header>
      <form className="flex flex-col gap-3 p-4" onSubmit={event => {
        event.preventDefault();
        if (!nodeDialog?.value.trim() || nodeDialog.value.includes("//")) return;
        updateNode(nodeDialog.node, nodeDialog.mode, nodeDialog.value);
        setNodeDialog(null);
      }}>
        <Dialog.Description className="text-ui-sm/4 text-ide-text-secondary">输入节点名称，不能包含 //。</Dialog.Description>
        <input autoFocus aria-label="节点名称" required value={nodeDialog?.value ?? ""} onChange={event => setNodeDialog(current => current ? { ...current, value: event.target.value } : current)} className="ide-control rounded-sm px-3 py-2 text-ui-title" />
        <footer className="flex justify-end gap-2"><Dialog.Close className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close><button type="submit" disabled={!nodeDialog?.value.trim() || nodeDialog.value.includes("//")} className="ide-button ide-button-primary rounded-sm px-4 py-1.5">保存</button></footer>
      </form>
    </DialogShell>
  </Dialog.Root>
  <Dialog.Root open={!!commentDialog} onOpenChange={open => { if (!open) setCommentDialog(null); }}>
    <DialogShell onOpenAutoFocus={event => { event.preventDefault(); document.getElementById("tree-node-comment")?.focus(); }}>
      <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3"><Dialog.Title className="font-medium">编辑节点备注</Dialog.Title><Dialog.Close aria-label="关闭" className="rounded-sm ide-compact-icon-button hover:bg-ide-hover"><X size={14} /></Dialog.Close></header>
      <form className="flex flex-col gap-3 p-4" onSubmit={event => { event.preventDefault(); saveComment(); }}>
        <Dialog.Description className="text-ui-sm/4 text-ide-text-secondary">备注将以 <code>//</code> 写入当前节点行。</Dialog.Description>
        <textarea id="tree-node-comment" value={commentDialog?.value ?? ""} onChange={event => setCommentDialog(current => current ? { ...current, value: event.target.value } : current)} rows={4} maxLength={500} placeholder="输入节点备注（可留空以删除）" className="ide-control w-full resize-y rounded-sm px-3 py-2 text-ui-title" />
        <footer className="flex justify-end gap-2"><Dialog.Close className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close><button type="submit" className="ide-button ide-button-primary rounded-sm px-4 py-1.5">保存</button></footer>
      </form>
    </DialogShell>
  </Dialog.Root>
  </ContextMenu.Root>;
}

function buildReverseTreeNetwork(root: ReverseTreeNode, color: string, counts: Map<string, number>) {
  const chainIds = new Set<number>();
  const collectChains = (node: ReverseTreeNode): void => {
    if (node.chainId !== undefined) chainIds.add(node.chainId);
    node.children.forEach(collectChains);
  };
  collectChains(root);
  const chainColor = (chainId: number | undefined) => chainId === undefined ? color : reverseTreeChainColors[chainId % reverseTreeChainColors.length];
  let nextId = 0;
  const layoutRoot = (node: ReverseTreeNode): ReverseTreeNode & { id: number } => ({ ...node, id: nextId++, children: node.children.map(layoutRoot) });
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const sideForChild = (child: TreeGraphNode): -1 | 0 | 1 => (child as ReverseTreeNode).kind === "ancestor" ? -1 : 1;
  const tree = layoutTreeMindMap([layoutRoot(root)], counts, sideForChild);
  const layoutNodes = new Map(tree.map(item => [item.node.id, item]));
  tree.forEach(({ node, x, y, width, height, depth, side, parent, wrap }) => {
    const source = node as ReverseTreeNode;
    if (source.kind === "match") return;
    const id = `reverse:${node.id}`;
    const roleClass = source.kind === "ancestor" ? "reverse-tree-ancestor" : source.kind === "descendant" ? "reverse-tree-descendant" : "";
    const nodeColor = chainColor(source.chainId);
    nodes.push({ id, type: "mindMap", position: { x, y }, data: { label: node.name, comment: node.comment, count: counts.get(node.name) ?? 1, filePath: source.sourcePath, line: source.sourceLine, side, depth, wrap, chainId: source.chainId }, className: `mind-map-node ${depth === 0 ? "mind-map-root" : depth === 1 ? "mind-map-branch" : node.children.length ? "mind-map-topic" : "mind-map-leaf"} ${roleClass}`, style: { width, height, "--mind-map-accent": color, "--mind-map-chain": nodeColor } as React.CSSProperties });
    if (parent !== undefined) {
      let parentLayout = layoutNodes.get(parent);
      while (parentLayout && (parentLayout.node as ReverseTreeNode).kind === "match") parentLayout = parentLayout.parent ? layoutNodes.get(parentLayout.parent) : undefined;
      if (parentLayout) {
        const parentSource = parentLayout.node as ReverseTreeNode;
        const edgeChainId = source.chainId ?? parentSource.chainId;
        const edgeColor = chainColor(edgeChainId);
        edges.push({ id: `${parentLayout.node.id}->${node.id}`, source: `reverse:${parentLayout.node.id}`, target: id, sourceHandle: side === -1 ? "left" : "right", type: "default", data: { chainId: edgeChainId }, style: { stroke: edgeColor, strokeWidth: 1, strokeOpacity: 0.5 } });
      }
    }
  });
  return { nodes, edges };
}

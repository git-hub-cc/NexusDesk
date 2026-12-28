import type { Tab } from "@/stores/workspaceStore";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Cloud, Globe, GitBranch, Mic, Package, Smartphone, Terminal, X, Settings2 } from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { Group, Panel, Separator, useIsResizing, usePanelRef } from "react-resizable-panels";
import { DndContext, PointerSensor, useSensor, useSensors, DragEndEvent, DragStartEvent, closestCenter, DragOverlay, type Modifier } from "@dnd-kit/core";
import { setLayoutResizing, useLayoutStore } from "@/stores/layoutStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { WindowTitleBar } from "./WindowTitleBar";
import { ActivityBar } from "./ActivityBar";
import { Sidebar } from "./Sidebar";
import { BottomPanel } from "./BottomPanel";
import { TabUI } from "@/components/editor/shared/EditorTabs";
import { AndroidMirrorWorkspace } from "@/components/editor/android/AndroidMirrorWorkspace";
import { EditorGroupPanel } from "@/components/editor/shared/EditorGroupPanel";
import { FileFormatStatusBar } from "@/components/editor/shared/FileFormatStatusBar";
import { RelationalView } from "@/components/relations/RelationalView";
import { GitSettings } from "./GitSettings";
import { SpeechRecognitionSettings } from "./SpeechRecognitionSettings";
import { BrowserSettings } from "./BrowserSettings";
import { AndroidConnectionSettings } from "./AndroidConnectionSettings";
import { TerminalSettings } from "./TerminalSettings";
import { SoftwareSettings } from "./SoftwareSettings";
import { CodexSettings } from "./CodexSettings";
import { NavigationSyncSettings } from "@/components/navigation/NavigationSyncSettings";
import { BasicSettings } from "./BasicSettings";
import OpenAIIcon from "@/assets/cli/openai.svg?react";
import { fileTreeMinWidth, sidebarPanelSizing, workspacePanelMinSize } from "@/features/workspace/utils/workspacePanelSizing";

export const Workspace: React.FC<{ fullscreen: boolean; onToggleFullscreen: () => void }> = ({ fullscreen, onToggleFullscreen }) => {
  const rightSidebarWidth = useLayoutStore(state => state.rightSidebarWidth);
  const setRightSidebarWidth = useLayoutStore(state => state.setRightSidebarWidth);
  const editorSplitRatio = useLayoutStore(state => state.editorSplitRatio);
  const setEditorSplitRatio = useLayoutStore(state => state.setEditorSplitRatio);
  const leftSidebarVisible = useLayoutStore(state => state.leftSidebarVisible);
  const rightSidebarVisible = useLayoutStore(state => state.rightSidebarVisible);
  const bottomPanelVisible = useLayoutStore(state => state.bottomPanelVisible) && !fullscreen;
  const bottomPanelHeight = useLayoutStore(state => state.bottomPanelHeight);
  const bottomPanelWidth = useLayoutStore(state => state.bottomPanelWidth);
  const bottomPanelAtSidebar = bottomPanelWidth === "sidebar" && leftSidebarVisible;
  const setBottomPanelHeight = useLayoutStore(state => state.setBottomPanelHeight);
  const leftSidebarWidth = useLayoutStore(state => state.leftSidebarWidth);
  const setLeftSidebarWidth = useLayoutStore(state => state.setLeftSidebarWidth);
  const pendingPanelSizes = useRef<Partial<Record<"leftSidebarWidth" | "rightSidebarWidth" | "editorSplitRatio" | "bottomPanelHeight", number>>>({});
  const panelDraggingRef = useRef(false);
  const tabLayoutUpdater = useRef<(() => void) | null>(null);
  const updatePanelSize = (key: "leftSidebarWidth" | "rightSidebarWidth" | "editorSplitRatio" | "bottomPanelHeight", value: number, update: (value: number) => void) => {
    const style = workspaceContainer.current?.style;
    if (style?.getPropertyValue(`--${key}`) !== `${value}%`) style?.setProperty(`--${key}`, `${value}%`);
    if (panelDraggingRef.current) pendingPanelSizes.current[key] = value;
    else if (useLayoutStore.getState()[key] !== value) update(value);
  };
  const onPanelDragging = (dragging: boolean) => {
    if (panelDraggingRef.current === dragging) return;
    window.dispatchEvent(new CustomEvent("terminal-panel-drag", { detail: dragging }));
    if (dragging) {
      panelDraggingRef.current = true;
      setLayoutResizing(true);
      workspaceContainer.current?.setAttribute("data-panel-dragging", "true");
      return;
    }
    const sizes = pendingPanelSizes.current;
    pendingPanelSizes.current = {};
    if (sizes.leftSidebarWidth !== undefined) setLeftSidebarWidth(sizes.leftSidebarWidth);
    if (sizes.rightSidebarWidth !== undefined) setRightSidebarWidth(sizes.rightSidebarWidth);
    if (sizes.editorSplitRatio !== undefined) setEditorSplitRatio(sizes.editorSplitRatio);
    if (sizes.bottomPanelHeight !== undefined) setBottomPanelHeight(sizes.bottomPanelHeight);
    panelDraggingRef.current = false;
    setLayoutResizing(false);
    workspaceContainer.current?.removeAttribute("data-panel-dragging");
    tabLayoutUpdater.current?.();
  };
  const resizingWorkspace = useIsResizing("workspace-panels");
  const resizingEditor = useIsResizing("editor-panels");
  const resizingHorizontalPanels = resizingWorkspace || resizingEditor;
  const finishPanelDrag = useRef(onPanelDragging);
  finishPanelDrag.current = onPanelDragging;
  useLayoutEffect(() => {
    finishPanelDrag.current(resizingHorizontalPanels);
  }, [resizingHorizontalPanels]);
  useEffect(() => () => finishPanelDrag.current(false), []);
  const horizontalContainer = useRef<HTMLDivElement>(null);
  const panelContainer = useRef<HTMLDivElement>(null);
  const sidebarContainer = useRef<HTMLDivElement>(null);
  const bottomContainer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = panelContainer.current;
    const sidebar = sidebarContainer.current;
    const bottom = bottomContainer.current;
    if (!container || !bottom || !bottomPanelVisible) return;
    // 使用实际像素同步占位和宽度，让文件树拖动时底部面板保持对齐。
    let frame: number | null = null;
    const update = () => {
      const height = `${bottom.getBoundingClientRect().height}px`;
      const width = bottomPanelAtSidebar && sidebar ? `${sidebar.getBoundingClientRect().width}px` : "";
      if (container.style.getPropertyValue("--bottom-panel-height") !== height) {
        container.style.setProperty("--bottom-panel-height", height);
      }
      if (container.style.getPropertyValue("--bottom-panel-width") !== width) {
        container.style.setProperty("--bottom-panel-width", width);
      }
    };
    // 占位样式会改变面板尺寸，将观察回调触发的写入移到下一帧。
    const observer = new ResizeObserver(() => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    });
    if (bottomPanelAtSidebar && sidebar) observer.observe(sidebar);
    observer.observe(bottom);
    update();
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [bottomPanelAtSidebar, bottomPanelVisible]);
  const workspaceContainer = useRef<HTMLDivElement>(null);
  const leftEditorContainer = useRef<HTMLDivElement>(null);
  const rightEditorContainer = useRef<HTMLDivElement>(null);
  const isSplitMode = useWorkspaceStore(state => state.isSplitMode);
  useLayoutEffect(() => {
    const workspace = workspaceContainer.current;
    const left = leftEditorContainer.current;
    const group = horizontalContainer.current?.firstElementChild;
    if (!workspace || !left || !group) return;
    let previousLeft: number | undefined;
    let previousWidth: number | undefined;
    const updateTabLayout = () => {
      const origin = workspace.getBoundingClientRect().left;
      const leftEdge = left.getBoundingClientRect().left - origin;
      const splitEdge = rightEditorContainer.current?.getBoundingClientRect().left;
      const split = splitEdge === undefined ? 0 : splitEdge - origin;
      const width = split - leftEdge;
      if (previousLeft !== leftEdge) {
        workspace.style.setProperty("--editor-tabs-left", `${leftEdge}px`);
        previousLeft = leftEdge;
      }
      if (previousWidth !== width) {
        workspace.style.setProperty("--editor-tabs-left-width", `${width}px`);
        previousWidth = width;
      }
    };
    tabLayoutUpdater.current = updateTabLayout;
    updateTabLayout();
    let frame: number | null = null;
    // 标题栏宽度会影响标签溢出，等面板观察结果稳定后再更新。
    const observer = new ResizeObserver(() => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        updateTabLayout();
      });
    });
    observer.observe(workspace);
    observer.observe(left);
    // 同时观察外层面板，因为调整侧栏尺寸也会移动编辑器。
    Array.from(group.children).forEach(child => observer.observe(child));
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      if (tabLayoutUpdater.current === updateTabLayout) tabLayoutUpdater.current = null;
      workspace.style.removeProperty("--editor-tabs-left");
      workspace.style.removeProperty("--editor-tabs-left-width");
    };
  }, [fullscreen, isSplitMode, leftSidebarVisible, rightSidebarVisible]);
  const [horizontalMinSize, setHorizontalMinSize] = useState(0);
  const [fileTreeMinSize, setFileTreeMinSize] = useState(0);
  useLayoutEffect(() => {
    const group = horizontalContainer.current?.firstElementChild;
    if (fullscreen || !(group instanceof HTMLElement)) return;
    const updateMinimum = () => {
      const handleWidth = Array.from(group.children)
        .filter(child => child.hasAttribute("data-separator"))
        .reduce((width, child) => width + child.getBoundingClientRect().width, 0);
      // 最小化或隐藏窗口可能报告空边界，保留最后有效的
      // 约束，避免分隔器重新分配并持久化错误宽度。
      if (group.clientWidth <= handleWidth || group.clientHeight <= 0) return;
      const panelCount = 1 + Number(leftSidebarVisible) + Number(rightSidebarVisible);
      setHorizontalMinSize(workspacePanelMinSize(group.clientWidth, handleWidth, panelCount));
      setFileTreeMinSize(workspacePanelMinSize(group.clientWidth, handleWidth, panelCount, fileTreeMinWidth));
    };
    updateMinimum();
    const observer = new ResizeObserver(updateMinimum);
    observer.observe(group);
    return () => observer.disconnect();
  }, [fullscreen, leftSidebarVisible, rightSidebarVisible]);
  const horizontalPanelMinimum = { minSize: `${horizontalMinSize}%` };
  const leftEditorPanel = usePanelRef();
  useLayoutEffect(() => {
    if (isSplitMode) leftEditorPanel.current?.resize(`${editorSplitRatio}%`);
  }, [isSplitMode, editorSplitRatio, leftEditorPanel]);
  const activeLeftTabId = useWorkspaceStore(state => state.activeLeftTabId);
  const activeRightTabId = useWorkspaceStore(state => state.activeRightTabId);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<"basic" | "git" | "speech" | "software" | "codex" | "navigation" | "terminal" | "browser" | "android">("basic");
  useEffect(() => {
    if (activeLeftTabId || activeRightTabId) setSettingsOpen(false);
  }, [activeLeftTabId, activeRightTabId]);

  const [activeDragTab, setActiveDragTab] = useState<{ tab: Tab; pane: "left" | "right" } | null>(null);
  const editorTabBarRef = useRef<HTMLDivElement>(null);

  const restrictDragToEditorTabBar: Modifier = ({ activeNodeRect, transform }) => {
    const tabBar = editorTabBarRef.current;
    if (!tabBar || !activeNodeRect) return transform;

    const bounds = tabBar.getBoundingClientRect();
    return {
      ...transform,
      x: Math.max(bounds.left - activeNodeRect.left, Math.min(transform.x, bounds.right - activeNodeRect.right)),
      y: Math.max(bounds.top - activeNodeRect.top, Math.min(transform.y, bounds.bottom - activeNodeRect.bottom)),
    };
  };

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 5,
      },
    })
  );

  const handleDragStart = (event: DragStartEvent) => {
    const { active } = event;
    if (active.data.current?.type === "tab") {
      setActiveDragTab({
        tab: (active.data.current.pane === "left" ? useWorkspaceStore.getState().leftTabs : useWorkspaceStore.getState().rightTabs).find(tab => tab.id === active.data.current?.tab.id) ?? active.data.current.tab,
        pane: active.data.current.pane as "left" | "right",
      });
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDragTab(null);
    const { active, over } = event;
    if (!over) return;

    const activeData = active.data.current;
    const overData = over.data.current;

    if (!activeData) return;

    const activeId = activeData.tab.id;
    const sourcePane = activeData.pane as "left" | "right";
    let targetPane = sourcePane;
    let overId: string | null = null;

    if (overData?.type === "tab") {
      targetPane = overData.pane as "left" | "right";
      overId = overData.tab.id;
    } else if (overData?.type === "tab-container") {
      targetPane = overData.pane as "left" | "right";
    }

    const { leftTabs, rightTabs, reorderTabs, moveTabAcrossPanes } = useWorkspaceStore.getState();

    if (sourcePane === targetPane) {
      if (overId && activeId !== overId) {
        const tabs = sourcePane === "left" ? leftTabs : rightTabs;
        if (tabs.find(tab => tab.id === overId)?.isPinned) return;
        const oldIndex = tabs.findIndex(t => t.id === activeId);
        const newIndex = tabs.findIndex(t => t.id === overId);
        if (oldIndex !== -1 && newIndex !== -1) {
          reorderTabs(sourcePane, oldIndex, newIndex);
        }
      }
    } else {
      const targetTabs = targetPane === "left" ? leftTabs : rightTabs;
      let newIndex = targetTabs.length;
      if (overId) {
        newIndex = targetTabs.findIndex(t => t.id === overId);
        if (newIndex === -1) newIndex = targetTabs.length;
      }
      moveTabAcrossPanes(activeId, sourcePane, targetPane, newIndex);
    }
  };

  const handleDragCancel = () => {
    setActiveDragTab(null);
  };

  return (
    <DndContext
      sensors={sensors}
      modifiers={[restrictDragToEditorTabBar]}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
      <div ref={workspaceContainer} className="workspace flex h-full min-h-0 flex-col"
        data-editor-fullscreen={fullscreen ? "" : undefined}
        data-left-sidebar-visible={leftSidebarVisible ? "" : undefined}
        style={{ "--left-sidebar-ratio": leftSidebarWidth / 100, "--file-tree-min-width": `${fileTreeMinWidth}px` } as React.CSSProperties}>
        <WindowTitleBar fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} editorTabBarRef={editorTabBarRef} />
        <div className="workspace-body flex min-h-0 flex-1 overflow-hidden">
          <ActivityBar settingsOpen={settingsOpen} onLeaveSettings={() => setSettingsOpen(false)} />
          <div ref={panelContainer} className="relative min-w-0 flex-1 overflow-hidden">
              <div ref={horizontalContainer} className="h-full min-w-0" style={{ paddingBottom: bottomPanelVisible && !bottomPanelAtSidebar ? "var(--bottom-panel-height)" : 0 }}>
                <Group id="workspace-panels" orientation="horizontal" className="h-full w-full">
                  {leftSidebarVisible && (
                    <>
                      <Panel
                        id="file-tree"
                        {...sidebarPanelSizing(leftSidebarWidth || 20, fileTreeMinSize)}
                        onResize={size => updatePanelSize("leftSidebarWidth", size.asPercentage, setLeftSidebarWidth)}
                        className="bg-ide-panel-bg"
                      >
                        <div ref={sidebarContainer} className="h-full min-w-0" style={{ paddingBottom: bottomPanelVisible && bottomPanelAtSidebar ? "var(--bottom-panel-height)" : 0 }}><Sidebar /></div>
                      </Panel>
                      <Separator className="ide-resize-handle ide-resize-handle-x ide-resize-handle-workspace ide-resize-handle-editor-start" />
                    </>
                  )}

                  <Panel id="editor-area" {...horizontalPanelMinimum} className="flex flex-col bg-ide-bg">
                    <Group id="editor-panels" orientation="horizontal" className="min-h-0 flex-1">
                        {/* 打开或关闭分屏时，保持左侧编辑器组挂载。 */}
                        {/* 左侧编辑器组 */}
                        <Panel key="left" panelRef={leftEditorPanel} id="left-editor" defaultSize={`${isSplitMode ? editorSplitRatio : 100}%`} onResize={size => { if (isSplitMode) updatePanelSize("editorSplitRatio", size.asPercentage, setEditorSplitRatio); }} minSize="20%" className="flex flex-col relative">
                          <div ref={leftEditorContainer} className="h-full min-w-0"><EditorGroupPanel groupId="left" /></div>
                        </Panel>

                        {isSplitMode && <Separator key="split-handle" className="ide-resize-handle ide-resize-handle-x ide-resize-handle-workspace z-10" />}

                        {/* 右侧编辑器组 */}
                        {isSplitMode && <Panel key="right" id="right-editor" defaultSize={`${100 - editorSplitRatio}%`} minSize="20%" className="flex flex-col relative">
                          <div ref={rightEditorContainer} className="h-full min-w-0"><EditorGroupPanel groupId="right" /></div>
                        </Panel>}
                    </Group>
                    <FileFormatStatusBar />
                  </Panel>
                  {rightSidebarVisible && (
                    <>
                      <Separator className="ide-resize-handle ide-resize-handle-x ide-resize-handle-workspace ide-resize-handle-editor-end" />
                      <Panel id="relations-sidebar" {...sidebarPanelSizing(rightSidebarWidth, horizontalMinSize)} onResize={size => updatePanelSize("rightSidebarWidth", size.asPercentage, setRightSidebarWidth)} className="bg-ide-panel-bg"><RelationalView /></Panel>
                    </>
                  )}
                </Group>

              </div>
            <div ref={bottomContainer} className="absolute bottom-0 left-0 z-20 flex flex-col bg-ide-panel-bg" style={{ display: bottomPanelVisible ? "flex" : "none", height: `${bottomPanelHeight}%`, width: bottomPanelAtSidebar ? "var(--bottom-panel-width)" : "100%" }}>
              <div role="separator" aria-label="调整底部面板高度" aria-orientation="horizontal" aria-valuemin={15} aria-valuemax={80} aria-valuenow={Math.round(bottomPanelHeight)} tabIndex={0} className="ide-resize-handle ide-resize-handle-y relative before:absolute before:-inset-y-1 before:inset-x-0" onKeyDown={event => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                setBottomPanelHeight(Math.min(80, Math.max(15, bottomPanelHeight + (event.key === "ArrowUp" ? 2 : -2))));
              }} onPointerDown={event => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                onPanelDragging(true);
              }} onPointerMove={event => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const bounds = panelContainer.current?.getBoundingClientRect();
                if (!bounds || bounds.height <= 0) return;
                const height = Math.min(80, Math.max(15, (bounds.bottom - event.clientY) / bounds.height * 100));
                if (bottomContainer.current) bottomContainer.current.style.height = `${height}%`;
                updatePanelSize("bottomPanelHeight", height, setBottomPanelHeight);
              }} onPointerUp={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
                onPanelDragging(false);
              }} onPointerCancel={() => onPanelDragging(false)} onLostPointerCapture={() => onPanelDragging(false)} />
              <div className="min-h-0 flex-1 overflow-hidden"><BottomPanel visible={bottomPanelVisible} onOpenTerminalSettings={() => { setSettingsSection("terminal"); setSettingsOpen(true); }} /></div>
            </div>
          </div>
        </div>
      </div>
      <AndroidMirrorWorkspace />
      <DialogShell purpose="settings">
        <header className="flex items-center justify-between border-b border-ide-panel-border px-5 py-4">
          <Dialog.Title className="text-ui-heading/7 font-semibold">设置</Dialog.Title>
          <Dialog.Close type="button" aria-label="关闭设置" className="rounded-sm ide-compact-icon-button hover:bg-ide-hover"><X size={14} /></Dialog.Close>
        </header>
        <Dialog.Description className="sr-only">管理应用设置。</Dialog.Description>
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <nav className="shrink-0 border-b border-ide-panel-border bg-ide-panel-bg p-4 sm:w-48 sm:border-b-0 sm:border-r" aria-label="设置列表">
            <button type="button" onClick={() => setSettingsSection("basic")} className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "basic" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "basic" ? "page" : undefined}><Settings2 size={14} />基本设置</button>
            <button type="button" onClick={() => setSettingsSection("git")} className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "git" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "git" ? "page" : undefined}><GitBranch size={14} />版本控制</button>
            <button type="button" onClick={() => setSettingsSection("speech")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "speech" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "speech" ? "page" : undefined}><Mic size={14} />语音识别</button>
            <button type="button" onClick={() => setSettingsSection("software")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "software" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "software" ? "page" : undefined}><Package size={14} />软件管理</button>
            <button type="button" onClick={() => setSettingsSection("codex")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "codex" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "codex" ? "page" : undefined}><OpenAIIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />Codex</button>
            <button type="button" onClick={() => setSettingsSection("navigation")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "navigation" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "navigation" ? "page" : undefined}><Cloud size={14} />云同步</button>
            <button type="button" onClick={() => setSettingsSection("terminal")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "terminal" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "terminal" ? "page" : undefined}><Terminal size={14} />终端</button>
            <button type="button" onClick={() => setSettingsSection("browser")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "browser" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "browser" ? "page" : undefined}><Globe size={14} />浏览器</button>
            <button type="button" onClick={() => setSettingsSection("android")} className={`mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-ui-title ${settingsSection === "android" ? "bg-ide-selection text-ide-fg" : "text-ide-text-secondary hover:bg-ide-hover hover:text-ide-fg"}`} aria-current={settingsSection === "android" ? "page" : undefined}><Smartphone size={14} />安卓连接</button>
          </nav>
          <div className="min-h-0 min-w-0 flex-1 overflow-auto">{settingsSection === "basic" ? <BasicSettings /> : settingsSection === "git" ? <GitSettings /> : settingsSection === "speech" ? <SpeechRecognitionSettings /> : settingsSection === "software" ? <SoftwareSettings /> : settingsSection === "codex" ? <CodexSettings /> : settingsSection === "navigation" ? <NavigationSyncSettings /> : settingsSection === "browser" ? <BrowserSettings /> : settingsSection === "android" ? <AndroidConnectionSettings /> : <TerminalSettings />}</div>
        </div>
      </DialogShell>
      </Dialog.Root>

      <DragOverlay dropAnimation={null}>
        {activeDragTab ? (
          <TabUI
            tab={activeDragTab.tab}
            pane={activeDragTab.pane}
            isActive={true}
            isOverlay={true}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
};

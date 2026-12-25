import { useHorizontalOverflow } from "@/hooks/useHorizontalOverflow";
import { displayPath } from "@/utils/paths";
import { isImage } from "@/utils/assets";
import { shallow } from "zustand/vanilla/shallow";
import { useShallow } from "zustand/react/shallow";
import React, { useState, useEffect, useLayoutEffect, forwardRef, useRef } from "react";
import * as ContextMenu from "@/utils/nativeMenu";
import * as DropdownMenu from "@/utils/nativeDropdownMenu";
import { X, ChevronDown, Pin, ExternalLink, GitBranch, Clock, Globe, Compass, Music2, Video, Smartphone, MessageCircle, Speaker, RefreshCwOff, Minus } from "lucide-react";
import { openNavigationHome } from "../browser/BrowserEditor";
import { MUSIC_HOME, VIDEO_HOME, CHAT_HOME, MIRROR_HOME, retryFileSave, useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { openContextMenuFromKeyboard } from "@/utils/contextMenu";
import { confirmAction } from "@/utils/dialogs";
import { setSpeechTarget } from "@/features/speech/utils/speechTarget";
import { SortableContext, horizontalListSortingStrategy, useSortable, type SortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useDroppable } from "@dnd-kit/core";
import { useWindowDrag } from "@/utils/useWindowDrag";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { startAndroidTabAudio, stopAndroidTabAudio, supportsTabAudio, useAndroidTabAudioStore } from "@/stores/androidTabAudioStore";

interface EditorTabsProps {
  pane: "left" | "right";
}

const NewTabButtons = ({ pane }: EditorTabsProps) => {
  const windowDrag = useWindowDrag();
  const open = (kind: "navigation" | "music" | "video" | "chat" | "mirror") => {
    if (kind === "navigation") {
      openNavigationHome(pane);
      return;
    }
    const state = useWorkspaceStore.getState();
    state.setFocusedPane(pane);
    const root = state.rootPath ?? "";
    if (kind === "mirror") {
      state.openTab({ id: MIRROR_HOME, path: MIRROR_HOME, title: "安卓连接", browser: { root, url: MIRROR_HOME } });
    } else if (kind === "music") {
      state.openTab({ id: "browser:music", path: "browser:music", title: "音乐", browser: { root, url: MUSIC_HOME } });
    } else if (kind === "chat") {
      state.openTab({ id: "browser:chat", path: "browser:chat", title: "对话", browser: { root, url: CHAT_HOME } });
    } else {
      state.openTab({ id: "browser:video", path: "browser:video", title: "视频", browser: { root, url: VIDEO_HOME } });
    }
  };
  return (
    <div className="flex h-full shrink-0 items-center no-drag-region" {...windowDrag}>
      <button type="button" disabled={isSnapshot} aria-label="打开导航" title="导航" onClick={() => open("navigation")} className="flex h-9 shrink-0 items-center gap-1.5 px-2 text-ui-sm/4 text-ide-text-secondary outline-none enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:cursor-not-allowed disabled:opacity-40">
        <Compass size={14} />
      </button>
      <button type="button" disabled={isSnapshot} aria-label="打开音乐" title="音乐" onClick={() => open("music")} className="flex h-9 shrink-0 items-center gap-1.5 px-2 text-ui-sm/4 text-ide-text-secondary outline-none enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:cursor-not-allowed disabled:opacity-40">
        <Music2 size={14} />
      </button>
      <button type="button" disabled={isSnapshot} aria-label="打开视频" title="视频" onClick={() => open("video")} className="flex h-9 shrink-0 items-center gap-1.5 px-2 text-ui-sm/4 text-ide-text-secondary outline-none enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:cursor-not-allowed disabled:opacity-40">
        <Video size={14} />
      </button>
      <button type="button" disabled={isSnapshot} aria-label="打开对话" title="对话" onClick={() => open("chat")} className="flex h-9 shrink-0 items-center gap-1.5 px-2 text-ui-sm/4 text-ide-text-secondary outline-none enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:cursor-not-allowed disabled:opacity-40">
        <MessageCircle size={14} />
      </button>
      <button type="button" disabled={isSnapshot} aria-label="打开安卓连接" title="安卓连接" onClick={() => open("mirror")} className="flex h-9 shrink-0 items-center gap-1.5 px-2 text-ui-sm/4 text-ide-text-secondary outline-none enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:cursor-not-allowed disabled:opacity-40">
        <Smartphone size={14} />
      </button>
    </div>
  );
};

// 避免正常且快速的自动保存导致待保存指示器闪烁。
const SaveIndicator: React.FC<{ isDirty: boolean; error?: string; path: string }> = ({ isDirty, error, path }) => {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!isDirty) {
      setVisible(false);
      return;
    }

    const timer = window.setTimeout(() => setVisible(true), 300);
    return () => window.clearTimeout(timer);
  }, [isDirty]);

  return (
      <button type="button" disabled={!error} onClick={event => { event.stopPropagation(); retryFileSave(path); }} aria-label={error ? `保存失败：${error}` : isDirty ? "尚未保存" : "已保存"} className="flex w-2 shrink-0 items-center justify-center" title={error ? `保存失败：${error}` : isDirty ? "尚未保存" : "已保存"}>
        <span className={`w-2 h-2 rounded-full ${error ? "bg-ide-danger" : "bg-ide-info"} ${error || (isDirty && visible) ? "visible" : "invisible"}`} />
      </button>
  );
};

// 提取纯视觉组件，方便在 SortableTab 和 DragOverlay 中复用
export const TabUI = forwardRef<HTMLDivElement, {
  tab: Tab & { isTemporary?: boolean; isVersionControl?: boolean; isBrowser?: boolean };
  pane: "left" | "right";
  isActive: boolean;
  isOverlay?: boolean;
  isDraggingPlaceholder?: boolean;
  onClose?: (e: React.MouseEvent) => void;
  onClick?: (e: React.MouseEvent) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  style?: React.CSSProperties;
} & React.HTMLAttributes<HTMLDivElement>>(({ tab, pane, isActive, isOverlay, isDraggingPlaceholder, onClose, onClick, onKeyDown, style, ...props }, ref) => {
  const isMirror = tab.browser?.url === MIRROR_HOME;
  const audioDevice = useAndroidTabAudioStore(state => {
    if (tab.browser?.url === MIRROR_HOME) {
      const mirror = state.mirrorAudioByPane[pane];
      return mirror?.enabled ? mirror.device : undefined;
    }
    return state.playback?.tabId === tab.id ? state.playback.device.model : undefined;
  });
  return (
      <div
          ref={ref}
          style={style}
          data-tab-id={tab.id}
          data-allow-keyboard-focus={isMirror && !isOverlay ? true : undefined}
          tabIndex={isOverlay ? -1 : 0}
          aria-label={(tab.isTemporary ?? !!tab.reverseTree) ? `${tab.title}（临时视图）` : tab.isExternal ? `${tab.title}（不属于当前项目）` : tab.title}
          onKeyDown={onKeyDown}
          onClick={onClick}
          className={`group flex items-center gap-2 px-3 workbench-tab-width h-9 border-r border-ide-panel-border text-ui-title select-none shrink-0 outline-none ${
              isOverlay ? "cursor-grabbing shadow-popover bg-ide-tab-active-bg text-ide-text-on-accent border-t-2 border-t-transparent opacity-90" :
                  isDraggingPlaceholder ? "opacity-20 bg-ide-tab-bg border-t-2 border-t-transparent" :
                  isActive ? `bg-ide-tab-active-bg text-ide-text-on-accent border-t-2 border-t-transparent ${tab.browser?.url === MIRROR_HOME ? "cursor-default" : tab.isPinned ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"}` :
                          `text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent border-t-2 border-t-transparent ${tab.browser?.url === MIRROR_HOME ? "cursor-default" : tab.isPinned ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"}`
          }`}
          {...props}
      >
        <span className="truncate flex-1 flex items-center gap-1" title={(tab.isTemporary ?? !!tab.reverseTree) ? "临时视图 · 反向生成树" : tab.isExternal ? `不属于当前项目\n${displayPath(tab.path)}` : displayPath(tab.path)}>
          {(tab.isVersionControl ?? (tab.diff !== undefined || !!tab.revision)) && <GitBranch size={12} aria-label="版本控制" className="shrink-0" />}
          {!(tab.isTemporary ?? !!tab.reverseTree) && tab.isExternal && <ExternalLink size={12} aria-hidden="true" className="shrink-0 text-ide-status-yellow" />}
          {(tab.isTemporary ?? !!tab.reverseTree) && <Clock size={12} aria-label="临时视图" className="shrink-0 text-ide-link" />}
          {tab.isBrowser && (tab.browser?.url === "nexusdesk:nav" ? <Compass size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === MUSIC_HOME ? <Music2 size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === MIRROR_HOME ? <Smartphone size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === VIDEO_HOME ? <Video size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === CHAT_HOME ? <MessageCircle size={12} className="shrink-0 text-ide-link" /> : <Globe size={12} className="shrink-0 text-ide-link" />)}
          <span className="truncate">{tab.browser?.url === MIRROR_HOME ? "安卓连接" : tab.title}</span>
        </span>
        {audioDevice !== undefined && <span className="shrink-0" title={`声音输出到 ${audioDevice || "安卓设备"}`}>
          <Speaker size={12} role="img" aria-label={`声音输出到 ${audioDevice || "安卓设备"}`} />
        </span>}
        {tab.autoRefreshTimedOut && (
          <span className="shrink-0 text-ide-status-yellow" title="文件读取超时，自动更新已停用。关闭并重新打开文件可恢复自动更新。">
            <RefreshCwOff size={12} role="img" aria-label="自动更新已停用" />
          </span>
        )}
        {tab.isPinned && <Pin size={12} className="shrink-0 text-ide-text-secondary rotate-45" />}
        <SaveIndicator isDirty={!!tab.isDirty} error={tab.saveError} path={tab.path} />
        {isMirror ? <button
            type="button"
            title="最小化安卓连接"
            aria-label="最小化安卓连接"
            data-allow-keyboard-focus
            tabIndex={0}
            disabled={!isActive || isOverlay}
            onClick={onClose}
            className="pointer-events-none flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-ide-text-secondary opacity-0 transition-opacity enabled:group-hover:pointer-events-auto enabled:group-hover:opacity-100 hover:bg-ide-hover hover:text-ide-text-on-accent active:bg-ide-selection-inactive focus-visible:bg-ide-hover focus-visible:opacity-100"
        >
          <Minus size={14} aria-hidden="true" />
        </button> : <button
            aria-label={`关闭 ${tab.title}`}
            onClick={onClose}
            className={`flex h-5 w-5 items-center justify-center rounded-sm text-ide-text-secondary hover:bg-ide-hover hover:text-ide-text-on-accent active:bg-ide-selection-inactive ${isActive || isOverlay ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        >
          <X size={14} />
        </button>}
      </div>
  );
});
TabUI.displayName = "TabUI";

const SortableTab = ({ tab, pane, isActive, closeImages, tabs, phoneConnected }: { tab: Tab, pane: "left" | "right", isActive: boolean, closeImages: (ids: string[], action: () => void) => Promise<void>, tabs: Tab[], phoneConnected: boolean }) => {
  const windowDrag = useWindowDrag(true);
  const audioSelected = useAndroidTabAudioStore(state => state.playback?.tabId === tab.id);
  const playback = useAndroidTabAudioStore(state => state.playback);
  const mirrorAudio = useAndroidTabAudioStore(state => state.mirrorAudioByPane[pane]);
  const isMirror = tab.browser?.url === MIRROR_HOME;
  const phoneAudioSelected = isMirror ? mirrorAudio?.enabled : audioSelected && playback?.started;
  const switchingPhoneAudio = audioSelected && (!playback?.started || playback.status === "stopping");
  const tabOnMirrorPhone = isMirror && playback && playback.device.serial === mirrorAudio?.serial;
  const supportsAudio = !isSnapshot && supportsTabAudio(tab);
  const { setActiveTab, closeTab, closeOtherTabs, closeLeftTabs, closeRightTabs, splitRight, closeSplit, toggleTabPin } = useWorkspaceStore(useShallow(state => ({ setActiveTab: state.setActiveTab, closeTab: state.closeTab, closeOtherTabs: state.closeOtherTabs, closeLeftTabs: state.closeLeftTabs, closeRightTabs: state.closeRightTabs, splitRight: state.splitRight, closeSplit: state.closeSplit, toggleTabPin: state.toggleTabPin })));
  const sortableId = `${pane}-${tab.id}`;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    data: { type: "tab", pane, tab },
    disabled: !!tab.isPinned,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
      <ContextMenu.Root key={tab.id}>
        <ContextMenu.Trigger asChild>
          <TabUI
              ref={setNodeRef}
              tab={tab}
              pane={pane}
              isActive={isActive}
              isDraggingPlaceholder={isDragging}
              style={style}
              {...attributes}
              {...listeners}
              {...(tab.isPinned ? windowDrag : {})}
              onKeyDown={event => {
                openContextMenuFromKeyboard(event);
                if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  setActiveTab(tab.id, pane);
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                setActiveTab(tab.id, pane);
              }}
              onClose={(e) => {
                e.stopPropagation();
                if (isMirror) {
                  const index = tabs.findIndex(item => item.id === tab.id);
                  setActiveTab(tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? null, pane);
                  return;
                }
                void closeImages([tab.id], () => closeTab(tab.id, pane));
              }}
          />
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content aria-label="标签页操作" collisionPadding={8} className="ide-menu w-48 text-ui-title" onClick={event => event.stopPropagation()}>
            <ContextMenu.Item className="ide-menu-item" onSelect={() => toggleTabPin(tab.id, pane)}>{tab.isPinned ? "取消固定" : "固定"}</ContextMenu.Item>
            {supportsAudio && phoneConnected &&
              <ContextMenu.Item className="ide-menu-item" disabled={switchingPhoneAudio || (isMirror && (!mirrorAudio || mirrorAudio.busy))} onSelect={() => {
                if (isMirror) mirrorAudio?.toggle();
                else void (audioSelected ? stopAndroidTabAudio() : startAndroidTabAudio(tab));
              }}>
                <Speaker size={14} aria-hidden="true" />
                {switchingPhoneAudio ? "正在切换手机外发声音" : phoneAudioSelected ? "停止在手机上外发声音" : tabOnMirrorPhone ? "切换为播放手机自身声音" : "在手机上外发声音"}
              </ContextMenu.Item>}
            <ContextMenu.Separator className="h-px bg-ide-border my-1 mx-2" />
            {isMirror && <ContextMenu.Item className="ide-menu-item" onSelect={() => closeTab(tab.id, pane)}>关闭安卓连接</ContextMenu.Item>}
            <ContextMenu.Item className="ide-menu-item" onSelect={() => void closeImages(tabs.filter(t => t.id !== tab.id && !t.isPinned).map(t => t.id), () => closeOtherTabs(tab.id, pane))}>关闭其他</ContextMenu.Item>
            <ContextMenu.Item className="ide-menu-item" onSelect={() => void closeImages(tabs.slice(0, tabs.indexOf(tab)).filter(t => !t.isPinned).map(t => t.id), () => closeLeftTabs(tab.id, pane))}>关闭左侧</ContextMenu.Item>
            <ContextMenu.Item className="ide-menu-item" onSelect={() => void closeImages(tabs.slice(tabs.indexOf(tab) + 1).filter(t => !t.isPinned).map(t => t.id), () => closeRightTabs(tab.id, pane))}>关闭右侧</ContextMenu.Item>
            <ContextMenu.Separator className="h-px bg-ide-border my-1 mx-2" />
            {pane === "left" ? (
                <ContextMenu.Item className="ide-menu-item" onSelect={() => splitRight(tab.id, pane)}>向右拆分</ContextMenu.Item>
            ) : (
                <ContextMenu.Item className="ide-menu-item" onSelect={() => void closeImages(tabs.map(t => t.id), closeSplit)}>关闭拆分</ContextMenu.Item>
            )}
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
  );
};

const getEditorTabSortingStrategy = (pane: EditorTabsProps["pane"]): SortingStrategy => args => {
  const tabs = pane === "left"
    ? useWorkspaceStore.getState().leftTabs
    : useWorkspaceStore.getState().rightTabs;
  const pinnedCount = tabs.filter(tab => tab.isPinned).length;
  return args.index < pinnedCount ? null : horizontalListSortingStrategy(args);
};

function useTabMetadata(pane: EditorTabsProps["pane"]) {
  // 仅订阅标签栏显示的元数据，不订阅文档内容。
  const selectTabs = React.useMemo(() => {
    let previous: (Pick<Tab, "id" | "path" | "title" | "isDirty" | "saveError" | "autoRefreshTimedOut" | "isPinned" | "isExternal" | "browser"> & { isBrowser: boolean; isVersionControl: boolean; isTemporary: boolean })[] = [];
    return (state: ReturnType<typeof useWorkspaceStore.getState>) => {
      previous = (pane === "left" ? state.leftTabs : state.rightTabs).map(tab => {
        const { id, path, title, isDirty, saveError, autoRefreshTimedOut, isPinned, isExternal, browser } = tab;
        const metadata = { id, path, title, isDirty, saveError, autoRefreshTimedOut, isPinned, isExternal, browser, isBrowser: !!tab.browser, isTemporary: !!tab.reverseTree, isVersionControl: tab.diff !== undefined || !!tab.revision };
        const old = previous.find(item => item.id === id);
        return old && shallow(old, metadata) ? old : metadata;
      });
      return previous;
    };
  }, [pane]);
  return useWorkspaceStore(useShallow(selectTabs));
}

export const EditorTabs: React.FC<EditorTabsProps & { phoneConnected: boolean }> = ({ pane, phoneConnected }) => {
  const tabs = useTabMetadata(pane);
  const sortingStrategy = React.useMemo(() => getEditorTabSortingStrategy(pane), [pane]);
  const activeTabId = useWorkspaceStore(state => pane === "left" ? state.activeLeftTabId : state.activeRightTabId);
  const isFocused = useWorkspaceStore(state => state.focusedPane === pane);
  const setFocusedPane = useWorkspaceStore(state => state.setFocusedPane);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const closeImages = async (ids: string[], action: () => void) => {
    const state = useWorkspaceStore.getState();
    const candidates = (pane === "left" ? state.leftTabs : state.rightTabs).filter(tab => ids.includes(tab.id) && isImage(tab.path) && tab.isDirty && !tab.revision && tab.diff === undefined);
    if (candidates.length && !await confirmAction("图片有尚未保存的修改。确定放弃修改并关闭吗？", { title: "未保存的图片", confirmLabel: "放弃修改", cancelLabel: "继续编辑", defaultAction: "cancel" })) return;
    action();
  };

  const { setNodeRef } = useDroppable({
    id: `tabs-container-${pane}`,
    data: { type: "tab-container", pane }
  });

  // 自动滚动逻辑：当激活的 Tab 改变时，确保其在可视区域内
  useLayoutEffect(() => {
    if (!activeTabId || !scrollContainerRef.current) return;
    const container = scrollContainerRef.current;
    const activeEl = Array.from(container.querySelectorAll<HTMLElement>("[data-tab-id]")).find(
      element => element.dataset.tabId === activeTabId,
    );

    if (activeEl) {
      const containerRect = container.getBoundingClientRect();
      const elRect = activeEl.getBoundingClientRect();

      if (elRect.left < containerRect.left) {
        container.scrollLeft -= (containerRect.left - elRect.left);
      } else if (elRect.right > containerRect.right) {
        container.scrollLeft += (elRect.right - containerRect.right);
      }
    }
  }, [activeTabId, tabs]);

  if (tabs.length === 0) {
    return (
        <div
            ref={setNodeRef}
            className="h-9 min-h-9 max-h-9 bg-ide-tab-bg border-b border-ide-panel-border flex items-center"
            onClick={() => { setFocusedPane(pane); setSpeechTarget({ kind: "editor", pane }); }}
        >
          <NewTabButtons pane={pane} />
          <div data-tauri-drag-region className="drag-region h-full min-w-8 flex-1" />
        </div>
    );
  }

  return (
      <>
        <style>{`.hide-scroll::-webkit-scrollbar { display: none; }`}</style>
        <div className="flex h-9 min-h-9 max-h-9 bg-ide-tab-bg border-b border-ide-panel-border w-full">
          <div
              ref={(node) => {
                setNodeRef(node);
                scrollContainerRef.current = node;
              }}
              data-tabs-container={pane}
              className={`w-max min-w-0 flex-[0_1_auto] relative flex overflow-x-auto overflow-y-hidden hide-scroll ${isFocused ? '' : 'opacity-80'}`}
              style={{ scrollbarWidth: 'none', msOverflowStyle: 'none', scrollBehavior: 'smooth' }}
              onClick={() => { setFocusedPane(pane); setSpeechTarget({ kind: "editor", pane }); }}
          >
            <SortableContext items={tabs.map(t => `${pane}-${t.id}`)} strategy={sortingStrategy}>
              {tabs.map((tab) => (
                  <SortableTab key={tab.id} tab={tab} pane={pane} isActive={tab.id === activeTabId} closeImages={closeImages} tabs={tabs} phoneConnected={phoneConnected} />
              ))}
            </SortableContext>
          </div>
          <div className="flex h-full shrink-0 items-center no-drag-region">
            <EditorTabList pane={pane} />
            <NewTabButtons pane={pane} />
          </div>
          <div data-tauri-drag-region className="drag-region h-full min-w-0 flex-1" />

        </div>
      </>
  );
};

function EditorTabList({ pane }: EditorTabsProps) {
  const tabs = useTabMetadata(pane);
  const activeTabId = useWorkspaceStore(state => pane === "left" ? state.activeLeftTabId : state.activeRightTabId);
  const { setActiveTab, reorderTabs } = useWorkspaceStore(useShallow(state => ({ setActiveTab: state.setActiveTab, reorderTabs: state.reorderTabs })));
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const hasOverflow = useHorizontalOverflow(container);
  useLayoutEffect(() => {
    setContainer(document.querySelector<HTMLElement>(`[data-tabs-container="${pane}"]`));
  }, [pane, tabs]);

  if (!hasOverflow) return null;

  return (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger className="window-control" aria-label="显示所有标签页" title="显示所有标签页" disabled={tabs.length === 0}>
              <ChevronDown size={14} />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content align="end" sideOffset={4} className="ide-menu ide-menu-tab-list w-64">
                {tabs.map(tab => (
                    <DropdownMenu.Item
                        key={tab.id}
                        className={`ide-menu-item justify-between ${tab.id === activeTabId ? 'bg-ide-selection/30 text-ide-text-on-accent' : ''}`}
                        onSelect={() => {
                          if (!tab.isPinned) {
                            const index = tabs.findIndex(item => item.id === tab.id);
                            const firstUnpinnedIndex = tabs.filter(item => item.isPinned).length;
                            if (index !== firstUnpinnedIndex) reorderTabs(pane, index, firstUnpinnedIndex);
                          }
                          setActiveTab(tab.id, pane);
                        }}
                    >
                      <span className="truncate flex-1 flex items-center gap-1" title={tab.isTemporary ? "临时视图 · 反向生成树" : tab.isExternal ? `不属于当前项目\n${displayPath(tab.path)}` : displayPath(tab.path)}>
                        {tab.isVersionControl && <GitBranch size={12} aria-label="版本控制" className="shrink-0" />}
                        {!tab.isTemporary && tab.isExternal && <ExternalLink size={12} aria-label="不属于当前项目" className="shrink-0 text-ide-status-yellow" />}
                        {tab.isTemporary && <Clock size={12} aria-label="临时视图" className="shrink-0 text-ide-link" />}
                        {tab.isBrowser && (tab.browser?.url === "nexusdesk:nav" ? <Compass size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === MUSIC_HOME ? <Music2 size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === MIRROR_HOME ? <Smartphone size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === VIDEO_HOME ? <Video size={12} className="shrink-0 text-ide-link" /> : tab.browser?.url === CHAT_HOME ? <MessageCircle size={12} className="shrink-0 text-ide-link" /> : <Globe size={12} className="shrink-0 text-ide-link" />)}
                        <span className="truncate">{tab.browser?.url === MIRROR_HOME ? "安卓连接" : tab.title}</span>
                      </span>
                      {tab.isPinned && <Pin size={12} className="shrink-0 text-ide-text-secondary rotate-45 mr-1" />}
                      {tab.isDirty && <span className="w-2 h-2 rounded-full bg-ide-info shrink-0" />}
                    </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
  );
}

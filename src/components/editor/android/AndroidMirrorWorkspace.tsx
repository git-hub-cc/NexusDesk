import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { MIRROR_HOME, useWorkspaceStore } from "@/stores/workspaceStore";
import { AndroidMirrorPanel } from "./AndroidMirrorPanel";

// 将投屏组件保留在同一 React 父组件下，避免标签页跨面板移动时
// 卸载解码器或断开手机连接。
function MirrorPosition({ id, pane, active, tabOpen, onSessionChange }: {
  id: string;
  pane: "left" | "right";
  active: boolean;
  tabOpen: boolean;
  onSessionChange: (id: string, connected: boolean) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const updateSession = useCallback((connected: boolean) => onSessionChange(id, connected), [id, onSessionChange]);
  useLayoutEffect(() => {
    if (!tabOpen) return;
    const host = document.querySelector<HTMLElement>(`[data-editor-mirror-host="${pane}"]`);
    const target = element.current;
    if (!host || !target) return;
    let frame: number | null = null;
    const layout = () => {
      frame = null;
      const rect = host.getBoundingClientRect();
      Object.assign(target.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    };
    const scheduleLayout = () => {
      if (frame === null) frame = requestAnimationFrame(layout);
    };
    layout();
    const observer = new ResizeObserver(scheduleLayout);
    // 祖先元素变化可能移动宿主位置，却不改变其尺寸。
    for (let parent: HTMLElement | null = host; parent; parent = parent.parentElement) observer.observe(parent);
    window.addEventListener("resize", scheduleLayout);
    return () => { observer.disconnect(); window.removeEventListener("resize", scheduleLayout); if (frame !== null) cancelAnimationFrame(frame); };
  }, [pane, active, tabOpen]);
  // 全屏层级设在外层，避免内部投屏被底部面板的层叠上下文遮挡。
  return <div ref={element} className={`fixed ${fullscreen && active ? "android-mirror-fullscreen" : ""} ${active ? "" : "hidden"}`} aria-hidden={!active} inert={!active}
    onPointerDown={() => useWorkspaceStore.getState().setFocusedPane(pane)}>
    <AndroidMirrorPanel active={active} pane={pane} tabOpen={tabOpen} onFullscreenChange={setFullscreen} onSessionChange={updateSession} />
  </div>;
}

export function AndroidMirrorWorkspace() {
  const { left, right, activeLeft, activeRight, split } = useWorkspaceStore(useShallow(state => ({
    left: state.leftTabs, right: state.rightTabs, activeLeft: state.activeLeftTabId, activeRight: state.activeRightTabId, split: state.isSplitMode,
  })));
  const [sessions, setSessions] = useState<ReadonlySet<string>>(() => new Set());
  const updateSession = useCallback((id: string, connected: boolean) => {
    setSessions(current => {
      if (current.has(id) === connected) return current;
      const next = new Set(current);
      if (connected) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const seen = new Set<string>();
  const tabs = ([['left', left, activeLeft], ['right', right, activeRight]] as const).flatMap(([pane, tabs, activeId]) =>
    tabs.filter(tab => tab.browser?.url === MIRROR_HOME).map(tab => {
      const key = seen.has(tab.id) ? `${tab.id}:copy` : tab.id;
      seen.add(key);
      return { key, pane, active: tab.id === activeId && (pane === "left" || split), tabOpen: true };
    }));
  // 副屏继续使用主投屏的音频与实体屏幕控制，关闭标签后暂时保留对应组件。
  for (const key of sessions) {
    if (!seen.has(key)) tabs.push({ key, pane: "left", active: false, tabOpen: false });
  }
  return <>{tabs.map(({ key, ...position }) =>
    <MirrorPosition key={key} id={key} {...position} onSessionChange={updateSession} />)}</>;
}

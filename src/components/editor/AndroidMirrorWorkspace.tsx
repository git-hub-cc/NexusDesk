import { useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { MIRROR_HOME, useWorkspaceStore } from "@/stores/workspaceStore";
import { AndroidMirrorPanel } from "./AndroidMirrorPanel";

// 将投屏组件保留在同一 React 父组件下，避免标签页跨面板移动时
// 卸载解码器或断开手机连接。
function MirrorPosition({ pane, active }: { pane: "left" | "right"; active: boolean }) {
  const element = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  useLayoutEffect(() => {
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
  }, [pane, active]);
  // 全屏层级设在外层，避免内部投屏被底部面板的层叠上下文遮挡。
  return <div ref={element} className={`fixed ${fullscreen && active ? "android-mirror-fullscreen" : ""} ${active ? "" : "hidden"}`} aria-hidden={!active} inert={!active}
    onPointerDown={() => useWorkspaceStore.getState().setFocusedPane(pane)}>
    <AndroidMirrorPanel active={active} pane={pane} onFullscreenChange={setFullscreen} />
  </div>;
}

export function AndroidMirrorWorkspace() {
  const { left, right, activeLeft, activeRight, split } = useWorkspaceStore(useShallow(state => ({
    left: state.leftTabs, right: state.rightTabs, activeLeft: state.activeLeftTabId, activeRight: state.activeRightTabId, split: state.isSplitMode,
  })));
  const seen = new Set<string>();
  return <>{([['left', left, activeLeft], ['right', right, activeRight]] as const).flatMap(([pane, tabs, activeId]) =>
    tabs.filter(tab => tab.browser?.url === MIRROR_HOME).map(tab => {
      const key = seen.has(tab.id) ? `${tab.id}:copy` : tab.id;
      seen.add(tab.id);
      return <MirrorPosition key={key} pane={pane} active={tab.id === activeId && (pane === "left" || split)} />;
    }))}</>;
}
